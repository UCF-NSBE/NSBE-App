import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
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

const makePrismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('Prisma error', {
    code,
    clientVersion: 'test',
  });

describe('AttendanceService', () => {
  let service: AttendanceService;

  const prismaMock = {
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

  beforeEach(async () => {
    jest.resetAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AttendanceService,
        {
          provide: PrismaService,
          useValue: prismaMock,
        },
        {
          provide: CacheService,
          useValue: {},
        },
      ],
    }).compile();

    service = module.get<AttendanceService>(AttendanceService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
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
