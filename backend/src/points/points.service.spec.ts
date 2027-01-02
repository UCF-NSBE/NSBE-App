import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PointsService } from './points.service';
import { PrismaService } from '../prisma/prisma.service';
import { BulkAwardPointsDto } from './dto/bulk-award-points.dto';

// Small fixed point types, so these tests don't depend on the real values.
jest.mock('./point-types.constant', () => ({
  POINT_TYPES: {
    general_award: { label: 'General Award', points: 5, zone: 'general' },
    labeled_award: {
      label: 'Labeled Award',
      points: 10,
      zone: 'program',
      requiresLabel: true,
    },
    gbm_attendance: {
      label: 'GBM Attendance',
      points: 2,
      zone: 'general',
      autoSource: 'gbm',
    },
    comm_award: { label: 'Comm Award', points: 3, zone: 'communication' },
  },
}));

const bulkDto = (overrides: Record<string, unknown> = {}) =>
  ({
    memberIds: ['m1'],
    pointTypeKey: 'general_award',
    semester: 'Fall 2026',
    ...overrides,
  }) as unknown as BulkAwardPointsDto;

const resolveDto = (lines: string[]) => ({ lines });

describe('PointsService', () => {
  let service: PointsService;

  const prismaMock = {
    member: { findUnique: jest.fn(), findMany: jest.fn() },
    pointEntry: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      delete: jest.fn(),
    },
    attendance: { findMany: jest.fn() },
    event: { findMany: jest.fn() },
  };

  beforeEach(async () => {
    jest.resetAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PointsService,
        { provide: PrismaService, useValue: prismaMock },
      ],
    }).compile();

    service = module.get<PointsService>(PointsService);
  });

  it('returns the point type definitions', () => {
    expect(service.getPointTypes()).toHaveProperty('general_award');
  });

  describe('bulkAwardPoints', () => {
    it('rejects an unknown point type', async () => {
      await expect(
        service.bulkAwardPoints(bulkDto({ pointTypeKey: 'nope' }), 'admin-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('requires a label when the point type needs one', async () => {
      await expect(
        service.bulkAwardPoints(
          bulkDto({ pointTypeKey: 'labeled_award' }),
          'admin-1',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prismaMock.pointEntry.create).not.toHaveBeenCalled();
    });

    it('awards points to a member that exists', async () => {
      prismaMock.member.findUnique.mockResolvedValue({ id: 'm1' });
      prismaMock.pointEntry.create.mockResolvedValue({});

      const result = await service.bulkAwardPoints(bulkDto(), 'admin-1');

      expect(prismaMock.pointEntry.create).toHaveBeenCalledWith({
        data: {
          memberId: 'm1',
          pointTypeKey: 'general_award',
          points: 5,
          semester: 'Fall 2026',
          label: null,
          note: null,
          awardedById: 'admin-1',
        },
      });
      expect(result).toEqual({ awarded: 1, skipped: 0, notFound: 0 });
    });

    it('counts members that do not exist as notFound', async () => {
      prismaMock.member.findUnique.mockResolvedValue(null);

      const result = await service.bulkAwardPoints(bulkDto(), 'admin-1');

      expect(prismaMock.pointEntry.create).not.toHaveBeenCalled();
      expect(result).toEqual({ awarded: 0, skipped: 0, notFound: 1 });
    });

    it('counts a duplicate award (P2002) as skipped', async () => {
      prismaMock.member.findUnique.mockResolvedValue({ id: 'm1' });
      prismaMock.pointEntry.create.mockRejectedValue({ code: 'P2002' });

      const result = await service.bulkAwardPoints(bulkDto(), 'admin-1');

      expect(result).toEqual({ awarded: 0, skipped: 1, notFound: 0 });
    });

    it('rethrows any other error from create', async () => {
      const dbError = new Error('database is down');
      prismaMock.member.findUnique.mockResolvedValue({ id: 'm1' });
      prismaMock.pointEntry.create.mockRejectedValue(dbError);

      await expect(service.bulkAwardPoints(bulkDto(), 'admin-1')).rejects.toBe(
        dbError,
      );
    });
  });

  describe('deleteEntry', () => {
    it('throws NotFoundException when the entry does not exist', async () => {
      prismaMock.pointEntry.findUnique.mockResolvedValue(null);

      await expect(service.deleteEntry('entry-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prismaMock.pointEntry.delete).not.toHaveBeenCalled();
    });

    it('deletes an entry that exists', async () => {
      prismaMock.pointEntry.findUnique.mockResolvedValue({ id: 'entry-1' });
      prismaMock.pointEntry.delete.mockResolvedValue({ id: 'entry-1' });

      await service.deleteEntry('entry-1');

      expect(prismaMock.pointEntry.delete).toHaveBeenCalledWith({
        where: { id: 'entry-1' },
      });
    });
  });

  describe('getSemesters', () => {
    it('merges both lists, removes duplicates and sorts Z to A', async () => {
      prismaMock.event.findMany.mockResolvedValue([
        { semester: 'Fall 2026' },
        { semester: 'Spring 2026' },
      ]);
      prismaMock.pointEntry.findMany.mockResolvedValue([
        { semester: 'Fall 2026' },
        { semester: 'Fall 2025' },
      ]);

      await expect(service.getSemesters()).resolves.toEqual([
        'Spring 2026',
        'Fall 2026',
        'Fall 2025',
      ]);
    });
  });

  describe('resolveMembers', () => {
    it('matches by email or name, skips blank lines and lists the rest as unresolved', async () => {
      prismaMock.member.findMany.mockResolvedValue([
        {
          id: 'm1',
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@example.com',
        },
        {
          id: 'm2',
          firstName: 'Bo',
          lastName: 'Chen',
          email: 'bo@example.com',
        },
      ]);

      const result = await service.resolveMembers(
        resolveDto(['ada@example.com', '  Bo  ', '', 'nobody']),
      );

      expect(result.resolved).toEqual([
        {
          line: 'ada@example.com',
          member: { id: 'm1', name: 'Ada Lovelace', email: 'ada@example.com' },
        },
        {
          line: 'Bo',
          member: { id: 'm2', name: 'Bo Chen', email: 'bo@example.com' },
        },
      ]);
      expect(result.unresolved).toEqual(['nobody']);
    });
  });

  describe('points totals', () => {
    const ada = { id: 'm1', firstName: 'Ada', lastName: 'Lovelace' };
    const bo = { id: 'm2', firstName: 'Bo', lastName: 'Chen' };

    it('getLeaderboard adds manual and attendance points and sorts by total', async () => {
      prismaMock.pointEntry.findMany.mockResolvedValue([
        { memberId: 'm1', points: 3, pointTypeKey: 'comm_award', member: ada },
      ]);
      prismaMock.attendance.findMany.mockResolvedValue([
        { event: { category: 'gbm' }, member: bo },
        { event: { category: 'gbm' }, member: ada },
      ]);

      const result = await service.getLeaderboard('Fall 2026');

      expect(result).toEqual([
        {
          memberId: 'm1',
          name: 'Ada Lovelace',
          totalPoints: 5,
          general: 2,
          communication: 3,
          program: 0,
          parliamentarian: 0,
        },
        {
          memberId: 'm2',
          name: 'Bo Chen',
          totalPoints: 2,
          general: 2,
          communication: 0,
          program: 0,
          parliamentarian: 0,
        },
      ]);
    });

    it('getMemberPoints totals manual and attendance points by zone', async () => {
      const entry = { id: 'e1', pointTypeKey: 'labeled_award', points: 10 };
      prismaMock.pointEntry.findMany.mockResolvedValue([entry]);
      prismaMock.attendance.findMany.mockResolvedValue([
        {
          event: {
            id: 'event-1',
            name: 'GBM 1',
            category: 'gbm',
            startTime: new Date('2026-09-01'),
          },
        },
      ]);

      const result = await service.getMemberPoints('m1', 'Fall 2026');

      expect(result.totalPoints).toBe(12);
      expect(result.zones).toEqual({
        general: 2,
        communication: 0,
        program: 10,
        parliamentarian: 0,
      });
      expect(result.manualEntries).toEqual([entry]);
      expect(result.autoEntries).toHaveLength(1);
    });
  });
});
