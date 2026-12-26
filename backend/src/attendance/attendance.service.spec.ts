import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AttendanceService } from './attendance.service';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';

const makeActiveEvent = () => ({
  id: 'event-1',
  isActive: true,
  qrSecret: 'secret',
  startTime: new Date(Date.now() - 60_000),
  endTime: new Date(Date.now() + 60_000),
});

const makeCreatedRecord = (checkInMethod: 'qr' | 'code') => ({
  id: 'attendance-1',
  memberId: 'member-1',
  eventId: 'event-1',
  checkInMethod,
  event: {
    id: 'event-1',
    name: 'Test Event',
    startTime: new Date(),
    endTime: new Date(),
    location: 'Room 101',
    category: 'general',
  },
});

const makePrismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('Prisma error', {
    code,
    clientVersion: 'test',
  });

describe('AttendanceService', () => {
  let service: AttendanceService;

  const prismaMock = {
    member: {
      findUnique: jest.fn(),
    },
    event: {
      findUnique: jest.fn(),
    },
    attendance: {
      upsert: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
    },
  };

  const cacheMock = {
    delPattern: jest.fn(),
    del: jest.fn(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();

    // Every check-in looks the member up first; default to an active member
    // so tests that aren't about deactivation don't have to set it up.
    prismaMock.member.findUnique.mockResolvedValue({ isActive: true });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AttendanceService,
        {
          provide: PrismaService,
          useValue: prismaMock,
        },
        {
          provide: CacheService,
          useValue: cacheMock,
        },
      ],
    }).compile();

    service = module.get<AttendanceService>(AttendanceService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('manual check-in', () => {
    it('lets an admin check in an active member', async () => {
      prismaMock.attendance.upsert.mockResolvedValue({ id: 'attendance-1' });

      await expect(
        service.manualCheckIn('admin-1', {
          memberId: 'member-1',
          eventId: 'event-1',
        }),
      ).resolves.toMatchObject({ id: 'attendance-1' });
      expect(prismaMock.attendance.upsert).toHaveBeenCalled();
    });

    it('rejects a member that does not exist', async () => {
      prismaMock.member.findUnique.mockResolvedValue(null);

      await expect(
        service.manualCheckIn('admin-1', {
          memberId: 'missing-member',
          eventId: 'event-1',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prismaMock.attendance.upsert).not.toHaveBeenCalled();
    });
  });

  describe('deactivated member', () => {
    beforeEach(() => {
      prismaMock.member.findUnique.mockResolvedValue({ isActive: false });
      prismaMock.event.findUnique.mockResolvedValue(makeActiveEvent());
      prismaMock.attendance.findUnique.mockResolvedValue(null);
    });

    it('cannot check in with a QR token', async () => {
      await expect(
        service.checkIn('member-1', { eventId: 'event-1', token: 'secret' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prismaMock.attendance.create).not.toHaveBeenCalled();
    });

    it('cannot check in with a code', async () => {
      await expect(
        service.checkInWithCode('member-1', { code: 'abc123' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prismaMock.attendance.create).not.toHaveBeenCalled();
    });

    it('cannot be checked in manually by an admin', async () => {
      await expect(
        service.manualCheckIn('admin-1', {
          memberId: 'member-1',
          eventId: 'event-1',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prismaMock.attendance.upsert).not.toHaveBeenCalled();
    });
  });

  describe('successful check-in', () => {
    beforeEach(() => {
      prismaMock.event.findUnique.mockResolvedValue(makeActiveEvent());
      prismaMock.attendance.findUnique.mockResolvedValue(null);
    });

    it('checkIn saves the QR check-in, returns the record and clears caches', async () => {
      const created = makeCreatedRecord('qr');
      prismaMock.attendance.create.mockResolvedValue(created);

      const result = await service.checkIn('member-1', {
        eventId: 'event-1',
        token: 'secret',
      });

      expect(prismaMock.attendance.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            memberId: 'member-1',
            eventId: 'event-1',
            checkInMethod: 'qr',
          },
        }),
      );
      expect(result).toEqual(created);
      expect(cacheMock.delPattern).toHaveBeenCalledWith('leaderboard:');
      expect(cacheMock.delPattern).toHaveBeenCalledWith('members:');
      expect(cacheMock.del).toHaveBeenCalledWith('user:member-1');
    });

    it('checkInWithCode saves the code check-in, returns the record and clears caches', async () => {
      const created = makeCreatedRecord('code');
      prismaMock.attendance.create.mockResolvedValue(created);

      const result = await service.checkInWithCode('member-1', {
        code: 'abc123',
      });

      expect(prismaMock.attendance.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            memberId: 'member-1',
            eventId: 'event-1',
            checkInMethod: 'code',
          },
        }),
      );
      expect(result).toEqual(created);
      expect(cacheMock.delPattern).toHaveBeenCalledWith('leaderboard:');
      expect(cacheMock.delPattern).toHaveBeenCalledWith('members:');
      expect(cacheMock.del).toHaveBeenCalledWith('user:member-1');
    });
  });

  describe('double-tap check-in', () => {
    beforeEach(() => {
      prismaMock.event.findUnique.mockResolvedValue(makeActiveEvent());
      // Simulates the race: the "already checked in" lookup finds nothing...
      prismaMock.attendance.findUnique.mockResolvedValue(null);
    });

    it('checkIn returns the friendly message when create hits P2002', async () => {
      // ...but the database unique constraint stops the second insert.
      prismaMock.attendance.create.mockRejectedValue(makePrismaError('P2002'));

      const promise = service.checkIn('member-1', {
        eventId: 'event-1',
        token: 'secret',
      });

      await expect(promise).rejects.toBeInstanceOf(BadRequestException);
      await expect(promise).rejects.toThrow(
        'You have already checked into this event',
      );
    });

    it('checkInWithCode returns the friendly message when create hits P2002', async () => {
      prismaMock.attendance.create.mockRejectedValue(makePrismaError('P2002'));

      const promise = service.checkInWithCode('member-1', {
        code: 'abc123',
      });

      await expect(promise).rejects.toBeInstanceOf(BadRequestException);
      await expect(promise).rejects.toThrow(
        'You have already checked into this event',
      );
    });

    it('checkIn rethrows a Prisma error that is not P2002', async () => {
      const otherError = makePrismaError('P2003');
      prismaMock.attendance.create.mockRejectedValue(otherError);

      await expect(
        service.checkIn('member-1', {
          eventId: 'event-1',
          token: 'secret',
        }),
      ).rejects.toBe(otherError);
    });

    it('checkInWithCode rethrows an unexpected non-Prisma error', async () => {
      const unexpected = new Error('database is down');
      prismaMock.attendance.create.mockRejectedValue(unexpected);

      await expect(
        service.checkInWithCode('member-1', { code: 'abc123' }),
      ).rejects.toBe(unexpected);
    });
  });
});
