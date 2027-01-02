import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { PointsController } from './points.controller';
import { PointsService } from './points.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtAuthGuard } from '../auth/jwt/jwt.guard';
import { isAdmin } from '../common/roles.util';
import { BulkAwardPointsDto } from './dto/bulk-award-points.dto';

// Role rules are tested elsewhere; here we only control the yes/no answer.
jest.mock('../common/roles.util', () => ({
  isAdmin: jest.fn(),
}));

const isAdminMock = isAdmin as unknown as jest.Mock;

const req = { user: { id: 'admin-1' } };
const bulkDto = {
  memberIds: ['m1'],
  pointTypeKey: 'general_award',
  semester: 'Fall 2026',
} as unknown as BulkAwardPointsDto;

describe('PointsController', () => {
  let controller: PointsController;

  const pointsServiceMock = {
    getPointTypes: jest.fn(),
    getSemesters: jest.fn(),
    getLeaderboard: jest.fn(),
    getMemberPoints: jest.fn(),
    getManualEntries: jest.fn(),
    bulkAwardPoints: jest.fn(),
    resolveMembers: jest.fn(),
    deleteEntry: jest.fn(),
  };

  const prismaMock = {
    member: { findUnique: jest.fn() },
  };

  beforeEach(async () => {
    jest.resetAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PointsController],
      providers: [
        { provide: PointsService, useValue: pointsServiceMock },
        { provide: PrismaService, useValue: prismaMock },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<PointsController>(PointsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('getPointTypes returns the types without an admin check', () => {
    pointsServiceMock.getPointTypes.mockReturnValue({ general_award: {} });

    expect(controller.getPointTypes()).toEqual({ general_award: {} });
    expect(prismaMock.member.findUnique).not.toHaveBeenCalled();
  });

  describe('non-admin users', () => {
    const adminCalls: Array<
      [string, (c: PointsController) => Promise<unknown>]
    > = [
      ['getSemesters', (c) => c.getSemesters(req)],
      ['getLeaderboard', (c) => c.getLeaderboard(req, 'Fall 2026')],
      ['getMemberPoints', (c) => c.getMemberPoints(req, 'm1', 'Fall 2026')],
      ['getManualEntries', (c) => c.getManualEntries(req, 'Fall 2026')],
      ['bulkAwardPoints', (c) => c.bulkAwardPoints(req, bulkDto)],
      ['resolveMembers', (c) => c.resolveMembers(req, { lines: ['a'] })],
      ['deleteEntry', (c) => c.deleteEntry(req, 'entry-1')],
    ];

    it.each(adminCalls)(
      '%s is rejected for a non-admin',
      async (_name, call) => {
        prismaMock.member.findUnique.mockResolvedValue({ role: 'member' });
        isAdminMock.mockReturnValue(false);

        await expect(call(controller)).rejects.toBeInstanceOf(
          ForbiddenException,
        );

        for (const fn of Object.values(pointsServiceMock)) {
          expect(fn).not.toHaveBeenCalled();
        }
      },
    );

    it.each(adminCalls)(
      '%s is rejected when the user is not found',
      async (_name, call) => {
        prismaMock.member.findUnique.mockResolvedValue(null);

        await expect(call(controller)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
      },
    );
  });

  describe('admin users', () => {
    beforeEach(() => {
      prismaMock.member.findUnique.mockResolvedValue({ role: 'admin' });
      isAdminMock.mockReturnValue(true);
    });

    it('getSemesters returns the service result', async () => {
      pointsServiceMock.getSemesters.mockResolvedValue(['Fall 2026']);

      await expect(controller.getSemesters(req)).resolves.toEqual([
        'Fall 2026',
      ]);
      expect(prismaMock.member.findUnique).toHaveBeenCalledWith({
        where: { id: 'admin-1' },
        select: { role: true },
      });
    });

    it('getLeaderboard passes the semester to the service', async () => {
      pointsServiceMock.getLeaderboard.mockResolvedValue([{ memberId: 'm1' }]);

      await expect(
        controller.getLeaderboard(req, 'Fall 2026'),
      ).resolves.toEqual([{ memberId: 'm1' }]);
      expect(pointsServiceMock.getLeaderboard).toHaveBeenCalledWith(
        'Fall 2026',
      );
    });

    it('getMemberPoints passes the member id and semester', async () => {
      pointsServiceMock.getMemberPoints.mockResolvedValue({ totalPoints: 5 });

      await expect(
        controller.getMemberPoints(req, 'm1', 'Fall 2026'),
      ).resolves.toEqual({ totalPoints: 5 });
      expect(pointsServiceMock.getMemberPoints).toHaveBeenCalledWith(
        'm1',
        'Fall 2026',
      );
    });

    it('getManualEntries passes the semester to the service', async () => {
      pointsServiceMock.getManualEntries.mockResolvedValue([{ id: 'e1' }]);

      await expect(
        controller.getManualEntries(req, 'Fall 2026'),
      ).resolves.toEqual([{ id: 'e1' }]);
      expect(pointsServiceMock.getManualEntries).toHaveBeenCalledWith(
        'Fall 2026',
      );
    });

    it('bulkAwardPoints passes the dto and the admin id', async () => {
      const summary = { awarded: 1, skipped: 0, notFound: 0 };
      pointsServiceMock.bulkAwardPoints.mockResolvedValue(summary);

      await expect(controller.bulkAwardPoints(req, bulkDto)).resolves.toEqual(
        summary,
      );
      expect(pointsServiceMock.bulkAwardPoints).toHaveBeenCalledWith(
        bulkDto,
        'admin-1',
      );
    });

    it('resolveMembers passes the dto to the service', async () => {
      const dto = { lines: ['ada@example.com'] };
      const result = { resolved: [], unresolved: ['ada@example.com'] };
      pointsServiceMock.resolveMembers.mockResolvedValue(result);

      await expect(controller.resolveMembers(req, dto)).resolves.toEqual(
        result,
      );
      expect(pointsServiceMock.resolveMembers).toHaveBeenCalledWith(dto);
    });

    it('deleteEntry passes the entry id to the service', async () => {
      pointsServiceMock.deleteEntry.mockResolvedValue({ id: 'entry-1' });

      await expect(controller.deleteEntry(req, 'entry-1')).resolves.toEqual({
        id: 'entry-1',
      });
      expect(pointsServiceMock.deleteEntry).toHaveBeenCalledWith('entry-1');
    });
  });
});
