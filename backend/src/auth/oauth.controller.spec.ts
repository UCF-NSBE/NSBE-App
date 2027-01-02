import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BadRequestException } from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import { OAuthController } from './oauth.controller';
import { OAuthService } from './oauth.service';
import { JwtAuthGuard } from './jwt/jwt.guard';
import { PrismaService } from '../prisma/prisma.service';
import { OAUTH_STATE_COOKIE, OAUTH_STATE_COOKIE_PATH } from './oauth-state';

/**
 * NSB-89: OAuth state used to live in an in-memory Map, so a restart (or a
 * second replica) between the start redirect and the provider callback broke
 * sign-in. State now travels in a signed cookie; these tests drive the start
 * route on one controller instance and the callback on a fresh one.
 */
describe('OAuthController state cookie', () => {
  const config: Record<string, string> = {
    SUPABASE_JWT_SECRET: 'test-supabase-jwt-secret',
    APP_BASE_URL: 'http://localhost:3000',
    OAUTH_BASE_URL: 'http://localhost:4000',
    GOOGLE_CLIENT_ID: 'google-client-id',
    GOOGLE_REDIRECT_URI: 'http://localhost:4000/api/auth/oauth/google/callback',
    DISCORD_CLIENT_ID: 'discord-client-id',
    DISCORD_REDIRECT_URI:
      'http://localhost:4000/api/auth/oauth/discord/callback',
  };

  const member = { id: 'member-1', email: 'm@example.com', role: 'member' };

  /** A fresh Nest module = a fresh process, as far as state is concerned. */
  async function bootInstance() {
    const prisma = {
      oAuthAccount: { findUnique: jest.fn(), create: jest.fn() },
      member: { findUnique: jest.fn(), update: jest.fn() },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [OAuthController],
      providers: [
        OAuthService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => config[key] },
        },
      ],
    })
      // Methods are called directly; the guard's own deps are out of scope here.
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    const service = moduleRef.get(OAuthService);
    const profile = {
      providerUserId: 'p-1',
      email: member.email,
      emailVerified: true,
    };
    const googleSpy = jest
      .spyOn(service, 'handleGoogleCallback')
      .mockResolvedValue(profile);
    jest.spyOn(service, 'handleDiscordCallback').mockResolvedValue(profile);
    const linkSpy = jest
      .spyOn(service, 'linkOrCreateAccount')
      .mockResolvedValue({
        member,
        requiresLinking: false,
        isAccountLinked: false,
        isNewAccount: false,
        accountNotFound: false,
      });
    jest.spyOn(service, 'generateJWT').mockReturnValue('jwt-token');

    return {
      controller: moduleRef.get(OAuthController),
      prisma,
      googleSpy,
      linkSpy,
    };
  }

  function mockRes() {
    return {
      cookie: jest.fn<void, [string, string, CookieOptions]>(),
      clearCookie: jest.fn<void, [string, CookieOptions]>(),
      redirect: jest.fn<void, [string]>(),
    };
  }

  const reqWithCookie = (value?: string) =>
    ({
      headers: value
        ? {
            cookie: `other=1; ${OAUTH_STATE_COOKIE}=${encodeURIComponent(value)}`,
          }
        : {},
      user: { id: member.id },
    }) as unknown as Request;

  /** Run the start route and return the cookie it set plus the state sent to the provider. */
  async function start(
    controller: OAuthController,
    provider: 'google' | 'discord',
    mode?: string,
  ) {
    const res = mockRes();
    if (provider === 'google') {
      await controller.googleAuth(mode as string, res as unknown as Response);
    } else {
      await controller.discordAuth(mode as string, res as unknown as Response);
    }
    expect(res.cookie).toHaveBeenCalledTimes(1);
    const [name, value, options] = res.cookie.mock.calls[0];
    const providerUrl = new URL(res.redirect.mock.calls[0][0]);
    return {
      name,
      value,
      options,
      state: providerUrl.searchParams.get('state') as string,
      providerUrl,
    };
  }

  async function callback(
    controller: OAuthController,
    provider: 'google' | 'discord',
    state: string | undefined,
    cookie: string | undefined,
    error?: string,
  ) {
    const res = mockRes();
    const args = [
      'auth-code',
      state as string,
      error as string,
      reqWithCookie(cookie),
      res as unknown as Response,
    ] as const;
    if (provider === 'google') {
      await controller.googleCallback(...args);
    } else {
      await controller.discordCallback(...args);
    }
    return { res, redirectUrl: new URL(res.redirect.mock.calls[0][0]) };
  }

  describe.each(['google', 'discord'] as const)('%s', (provider) => {
    it('start sets an httpOnly, Lax, path-scoped, 10 minute cookie and redirects to the provider', async () => {
      const { controller } = await bootInstance();
      const { name, value, options, state } = await start(controller, provider);

      expect(name).toBe(OAUTH_STATE_COOKIE);
      expect(value).toMatch(/^[\w-]+\.[\w-]+$/);
      expect(state).toMatch(/^[0-9a-f]{64}$/);
      expect(options).toEqual({
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: OAUTH_STATE_COOKIE_PATH,
        maxAge: 10 * 60 * 1000,
      });
    });

    it('completes login when the callback hits a NEW instance (backend restarted)', async () => {
      const before = await bootInstance();
      const { value, state } = await start(before.controller, provider);

      const after = await bootInstance();
      const { res, redirectUrl } = await callback(
        after.controller,
        provider,
        state,
        value,
      );

      expect(redirectUrl.pathname).toBe('/auth/callback');
      expect(redirectUrl.searchParams.get('token')).toBe('jwt-token');
      expect(redirectUrl.searchParams.get('error')).toBeNull();
      expect(res.clearCookie).toHaveBeenCalledWith(
        OAUTH_STATE_COOKIE,
        expect.objectContaining({ path: OAUTH_STATE_COOKIE_PATH }),
      );
    });

    it.each([
      ['no cookie', () => undefined, (s: string) => s],
      ['a tampered cookie', (v: string) => `${v}x`, (s: string) => s],
      ['a mismatched state', (v: string) => v, () => 'f'.repeat(64)],
    ])(
      'rejects the callback with %s and clears the cookie',
      async (_label, cookieOf, stateOf) => {
        const { controller, linkSpy } = await bootInstance();
        const { value, state } = await start(controller, provider);

        const { res, redirectUrl } = await callback(
          controller,
          provider,
          stateOf(state),
          cookieOf(value),
        );

        expect(redirectUrl.searchParams.get('error')).toBe(
          'Invalid or expired state parameter',
        );
        expect(redirectUrl.searchParams.get('token')).toBeNull();
        expect(res.clearCookie).toHaveBeenCalled();
        expect(linkSpy).not.toHaveBeenCalled();
      },
    );

    it('rejects an expired cookie', async () => {
      const { controller } = await bootInstance();
      const { value, state } = await start(controller, provider);

      const realNow = Date.now();
      const nowSpy = jest
        .spyOn(Date, 'now')
        .mockReturnValue(realNow + 10 * 60 * 1000 + 1);
      try {
        const { redirectUrl } = await callback(
          controller,
          provider,
          state,
          value,
        );
        expect(redirectUrl.searchParams.get('error')).toBe(
          'Invalid or expired state parameter',
        );
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('clears the cookie even when the provider returns an error', async () => {
      const { controller } = await bootInstance();
      const { value, state } = await start(controller, provider);

      const { res, redirectUrl } = await callback(
        controller,
        provider,
        state,
        value,
        'access_denied',
      );

      expect(redirectUrl.searchParams.get('error')).toContain('access_denied');
      expect(res.clearCookie).toHaveBeenCalled();
    });

    it.each([
      ['login', false],
      ['signup', true],
      [undefined, true],
    ])(
      'carries mode=%s through the cookie (allowCreate=%s)',
      async (mode, allowCreate) => {
        const before = await bootInstance();
        const { value, state } = await start(before.controller, provider, mode);

        const after = await bootInstance();
        await callback(after.controller, provider, state, value);

        expect(after.linkSpy).toHaveBeenCalledWith(
          provider,
          expect.anything(),
          { allowCreate },
        );
      },
    );
  });

  it('rejects a Google cookie on the Discord callback', async () => {
    const { controller } = await bootInstance();
    const { value, state } = await start(controller, 'google');

    const { redirectUrl } = await callback(controller, 'discord', state, value);

    expect(redirectUrl.searchParams.get('error')).toBe(
      'Invalid or expired state parameter',
    );
  });

  it('passes the PKCE verifier from the cookie to the Google token exchange', async () => {
    const before = await bootInstance();
    const { value, state, providerUrl } = await start(
      before.controller,
      'google',
    );
    expect(providerUrl.searchParams.get('code_challenge')).toBeTruthy();

    const after = await bootInstance();
    await callback(after.controller, 'google', state, value);

    const [, verifier] = after.googleSpy.mock.calls[0];
    expect(typeof verifier).toBe('string');
    expect(verifier?.length).toBeGreaterThan(20);
  });

  describe('POST /link', () => {
    it('rejects when the state cookie is missing', async () => {
      const { controller } = await bootInstance();
      const res = mockRes();
      await expect(
        controller.linkAccount(
          reqWithCookie(undefined),
          res as unknown as Response,
          { provider: 'google', code: 'c', state: 's' } as any,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('links when the state cookie verifies', async () => {
      const { controller, value, state, prisma } = await (async () => {
        const inst = await bootInstance();
        const started = await start(inst.controller, 'google');
        return { ...inst, ...started };
      })();
      prisma.oAuthAccount.findUnique.mockResolvedValue(null);
      prisma.member.findUnique.mockResolvedValue({
        ...member,
        emailVerified: true,
      });

      const res = mockRes();
      await expect(
        controller.linkAccount(
          reqWithCookie(value),
          res as unknown as Response,
          { provider: 'google', code: 'c', state } as any,
        ),
      ).resolves.toEqual({
        success: true,
        message: 'Account linked successfully',
      });
      expect(res.clearCookie).toHaveBeenCalled();
    });
  });
});
