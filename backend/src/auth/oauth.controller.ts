import {
  Controller,
  Get,
  Query,
  Res,
  BadRequestException,
  Req,
  UseGuards,
  Post,
  Body,
} from '@nestjs/common';
import { Response, Request, CookieOptions } from 'express';
import { OAuthService, OAuthProvider } from './oauth.service';
import { JwtAuthGuard } from './jwt/jwt.guard';
import { PrismaService } from '../prisma/prisma.service';
import { LinkOAuthDto } from './dto/link-oauth.dto';
import {
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_COOKIE_PATH,
  OAUTH_STATE_TTL_MS,
  OAuthStatePayload,
  readCookie,
  signOAuthState,
  verifyOAuthState,
} from './oauth-state';

function parseOAuthMode(raw?: string): 'login' | 'signup' | undefined {
  if (raw === 'login' || raw === 'signup') return raw;
  return undefined;
}

@Controller('auth/oauth')
export class OAuthController {
  constructor(
    private oauthService: OAuthService,
    private prisma: PrismaService,
  ) {}

  private stateCookieOptions(): CookieOptions {
    return {
      httpOnly: true,
      secure: this.oauthService.isSecureCookie(),
      // Lax: the provider's callback is a top-level GET navigation, so the
      // cookie is sent; cross-site subrequests never carry it.
      sameSite: 'lax',
      path: OAUTH_STATE_COOKIE_PATH,
    };
  }

  /**
   * Mint a fresh `state` and store it (with PKCE verifier and mode) in a
   * signed cookie on this browser. Replaces the old in-memory map (NSB-89),
   * so the callback can be handled by a restarted process or another replica.
   */
  private issueState(
    res: Response,
    provider: OAuthProvider,
    mode: string | undefined,
    codeVerifier?: string,
  ): string {
    const state = this.oauthService.generateStateToken();
    const payload: OAuthStatePayload = {
      state,
      provider,
      codeVerifier,
      mode: parseOAuthMode(mode),
      exp: Date.now() + OAUTH_STATE_TTL_MS,
    };
    res.cookie(
      OAUTH_STATE_COOKIE,
      signOAuthState(payload, this.oauthService.getOAuthStateKey()),
      { ...this.stateCookieOptions(), maxAge: OAUTH_STATE_TTL_MS },
    );
    return state;
  }

  /**
   * Read, verify, and clear the state cookie. Returns null when it is missing,
   * tampered, expired, for another provider, or does not match `queryState`.
   */
  private consumeState(
    req: Request,
    res: Response,
    provider: OAuthProvider,
    queryState: string | undefined,
  ): OAuthStatePayload | null {
    const cookie = readCookie(req, OAUTH_STATE_COOKIE);
    res.clearCookie(OAUTH_STATE_COOKIE, this.stateCookieOptions());
    return verifyOAuthState(
      cookie,
      queryState,
      provider,
      this.oauthService.getOAuthStateKey(),
    );
  }

  /**
   * Initiate Google OAuth flow
   */
  @Get('google')
  async googleAuth(@Query('mode') mode: string, @Res() res: Response) {
    try {
      const { codeVerifier, codeChallenge } = this.oauthService.generatePKCE();
      const state = this.issueState(res, 'google', mode, codeVerifier);

      const authUrl = this.oauthService.getGoogleAuthUrl(state, codeChallenge);
      return res.redirect(authUrl);
    } catch (error: any) {
      console.error('Google OAuth start error:', error);
      return res.redirect(
        this.oauthService.getRedirectUrl(
          undefined,
          'Failed to initiate Google OAuth',
        ),
      );
    }
  }

  /**
   * Handle Google OAuth callback
   */
  @Get('google/callback')
  async googleCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('error') error: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      // Always read and clear the cookie first, so it is single-use even when
      // the provider reports an error.
      const storedState = this.consumeState(req, res, 'google', state);

      if (error) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            `Google OAuth error: ${error}`,
          ),
        );
      }

      if (!code || !state) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            'Missing code or state parameter',
          ),
        );
      }

      if (!storedState) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            'Invalid or expired state parameter',
          ),
        );
      }

      // Handle OAuth callback
      const profile = await this.oauthService.handleGoogleCallback(
        code,
        storedState.codeVerifier,
      );

      // Link or create account
      const {
        member,
        requiresLinking,
        isAccountLinked,
        isNewAccount,
        accountNotFound,
      } = await this.oauthService.linkOrCreateAccount('google', profile, {
        allowCreate: storedState.mode !== 'login',
      });

      if (accountNotFound) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            'No account found. Please sign up first.',
          ),
        );
      }

      if (requiresLinking) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            undefined,
            true,
            profile.email || undefined,
            'google',
          ),
        );
      }

      if (!member) {
        return res.redirect(
          this.oauthService.getRedirectUrl(undefined, 'Authentication failed'),
        );
      }

      // Generate JWT
      const token = this.oauthService.generateJWT(member);

      // Redirect to frontend with token
      return res.redirect(
        this.oauthService.getRedirectUrl(
          token,
          undefined,
          false,
          undefined,
          'google',
          isAccountLinked,
          isNewAccount,
        ),
      );
    } catch (error: any) {
      // Log the detail; do not put it in a redirect URL. The browser follows
      // that URL, so the message lands in history, the Referer header, and any
      // proxy or CDN access log along the way.
      console.error('Google OAuth callback error:', error);
      return res.redirect(
        this.oauthService.getRedirectUrl(undefined, 'Authentication failed'),
      );
    }
  }

  /**
   * Initiate Discord OAuth flow
   */
  @Get('discord')
  async discordAuth(@Query('mode') mode: string, @Res() res: Response) {
    try {
      const state = this.issueState(res, 'discord', mode);

      const authUrl = this.oauthService.getDiscordAuthUrl(state);
      return res.redirect(authUrl);
    } catch (error: any) {
      console.error('Discord OAuth start error:', error);
      return res.redirect(
        this.oauthService.getRedirectUrl(
          undefined,
          'Failed to initiate Discord OAuth',
        ),
      );
    }
  }

  /**
   * Handle Discord OAuth callback
   */
  @Get('discord/callback')
  async discordCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('error') error: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      const storedState = this.consumeState(req, res, 'discord', state);

      if (error) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            `Discord OAuth error: ${error}`,
          ),
        );
      }

      if (!code || !state) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            'Missing code or state parameter',
          ),
        );
      }

      if (!storedState) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            'Invalid or expired state parameter',
          ),
        );
      }

      // Handle OAuth callback
      const profile = await this.oauthService.handleDiscordCallback(code);

      // Link or create account
      const {
        member,
        requiresLinking,
        isAccountLinked,
        isNewAccount,
        accountNotFound,
      } = await this.oauthService.linkOrCreateAccount('discord', profile, {
        allowCreate: storedState.mode !== 'login',
      });

      if (accountNotFound) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            'No account found. Please sign up first.',
          ),
        );
      }

      if (requiresLinking) {
        return res.redirect(
          this.oauthService.getRedirectUrl(
            undefined,
            undefined,
            true,
            profile.email || undefined,
            'discord',
          ),
        );
      }

      if (!member) {
        return res.redirect(
          this.oauthService.getRedirectUrl(undefined, 'Authentication failed'),
        );
      }

      // Generate JWT
      const token = this.oauthService.generateJWT(member);

      // Redirect to frontend with token
      return res.redirect(
        this.oauthService.getRedirectUrl(
          token,
          undefined,
          false,
          undefined,
          'discord',
          isAccountLinked,
          isNewAccount,
        ),
      );
    } catch (error: any) {
      console.error('Discord OAuth callback error:', error);
      return res.redirect(
        this.oauthService.getRedirectUrl(undefined, 'Authentication failed'),
      );
    }
  }

  /**
   * Manually link OAuth account to existing account (requires authentication)
   */
  @Post('link')
  @UseGuards(JwtAuthGuard)
  async linkAccount(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: LinkOAuthDto,
  ) {
    try {
      const userId = (req as any).user.id;
      const { provider, code, state } = body;

      if (!provider || !code || !state) {
        throw new BadRequestException('Missing required fields');
      }

      // Same signed-cookie check as the callbacks. No frontend caller today;
      // a future link UI must start via the redirect flow so the cookie exists.
      const storedState = this.consumeState(req, res, provider, state);
      if (!storedState) {
        throw new BadRequestException('Invalid or expired state parameter');
      }

      // Get profile from OAuth provider
      const profile =
        provider === 'google'
          ? await this.oauthService.handleGoogleCallback(
              code,
              storedState.codeVerifier,
            )
          : await this.oauthService.handleDiscordCallback(code);

      // Check if OAuth account already linked to another user
      const existingOAuthAccount = await this.prisma.oAuthAccount.findUnique({
        where: {
          provider_providerUserId: {
            provider,
            providerUserId: profile.providerUserId,
          },
        },
      });

      if (existingOAuthAccount) {
        throw new BadRequestException(
          'This OAuth account is already linked to another user',
        );
      }

      // Get current user
      const currentUser = await this.prisma.member.findUnique({
        where: { id: userId },
      });

      if (!currentUser) {
        throw new BadRequestException('User not found');
      }

      // SECURITY: these are two separate requirements and were previously
      // ANDed into one condition, which meant an UNVERIFIED provider email
      // skipped the mismatch check entirely - the `emailVerified` term short-
      // circuited it. The link always targets the caller's own row, so this is
      // not an escalation today, but the schema already indexes
      // (provider, providerEmail); the moment any lookup uses that index, a
      // link carrying someone else's address becomes an impersonation
      // primitive. Check them independently.
      if (
        profile.email &&
        currentUser.email.toLowerCase() !== profile.email.toLowerCase()
      ) {
        throw new BadRequestException(
          'Email mismatch - cannot link accounts with different emails',
        );
      }

      if (!profile.emailVerified) {
        throw new BadRequestException(
          'This provider has not verified the email address on that account. Verify it with the provider, then try linking again.',
        );
      }

      // Create OAuth account link
      await this.prisma.oAuthAccount.create({
        data: {
          userId: currentUser.id,
          provider,
          providerUserId: profile.providerUserId,
          providerEmail: profile.email,
          emailVerified: profile.emailVerified,
        },
      });

      // Update email verification if needed
      if (profile.emailVerified && !currentUser.emailVerified) {
        await this.prisma.member.update({
          where: { id: currentUser.id },
          data: { emailVerified: true },
        });
      }

      return {
        success: true,
        message: 'Account linked successfully',
      };
    } catch (error: any) {
      console.error('Link account error:', error);
      throw error;
    }
  }
}
