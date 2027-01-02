import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { CheckInDto } from './dto/check-in.dto';
import { CheckInWithCodeDto } from './dto/check-in-code.dto';
import { ManualCheckInDto } from './dto/manual-check-in.dto';

@Injectable()
export class AttendanceService {
  constructor(
    private prisma: PrismaService,
    private cache: CacheService,
  ) {}

  /**
   * Deactivated members must not accumulate attendance. The JWT guard already
   * blocks them from self check-in, but manual check-in targets a different
   * member than the requesting admin, so the service checks too.
   */
  private async assertMemberActive(memberId: string) {
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      select: { isActive: true },
    });

    if (!member) {
      throw new NotFoundException('Member not found');
    }

    if (!member.isActive) {
      throw new ForbiddenException('This member account has been deactivated');
    }
  }

  async checkIn(memberId: string, dto: CheckInDto) {
    await this.assertMemberActive(memberId);

    const event = await this.prisma.event.findUnique({
      where: { id: dto.eventId },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (!event.isActive) {
      throw new BadRequestException('Event is not active');
    }

    if (dto.token !== event.qrSecret) {
      throw new BadRequestException('Invalid QR code');
    }

    const now = new Date();
    if (now < event.startTime || now > event.endTime) {
      throw new BadRequestException('Event is not currently running');
    }

    // Check if already checked in
    const existingAttendance = await this.prisma.attendance.findUnique({
      where: {
        memberId_eventId: {
          memberId,
          eventId: dto.eventId,
        },
      },
    });

    if (existingAttendance) {
      throw new BadRequestException('You have already checked into this event');
    }

    const attendance = await this.createAttendance(memberId, dto.eventId, 'qr');

    // Invalidate related caches (leaderboard, user stats, member lists)
    this.cache.delPattern('leaderboard:');
    this.cache.delPattern('members:');
    this.cache.del(`user:${memberId}`);

    return {
      ...attendance,
      event: attendance.event,
    };
  }

  async checkInWithCode(memberId: string, dto: CheckInWithCodeDto) {
    await this.assertMemberActive(memberId);

    // Find event by check-in code
    const event = await this.prisma.event.findUnique({
      where: { checkInCode: dto.code.toUpperCase() },
    });

    if (!event) {
      throw new NotFoundException('Invalid check-in code');
    }

    if (!event.isActive) {
      throw new BadRequestException('Event is not active');
    }

    const now = new Date();
    if (now < event.startTime || now > event.endTime) {
      throw new BadRequestException('Event is not currently running');
    }

    // Check if already checked in
    const existingAttendance = await this.prisma.attendance.findUnique({
      where: {
        memberId_eventId: {
          memberId,
          eventId: event.id,
        },
      },
    });

    if (existingAttendance) {
      throw new BadRequestException('You have already checked into this event');
    }

    const attendance = await this.createAttendance(memberId, event.id, 'code');

    // Invalidate related caches (leaderboard, user stats, member lists)
    this.cache.delPattern('leaderboard:');
    this.cache.delPattern('members:');
    this.cache.del(`user:${memberId}`);

    return {
      ...attendance,
      event: attendance.event,
    };
  }

  private async createAttendance(
    memberId: string,
    eventId: string,
    checkInMethod: 'qr' | 'code',
  ) {
    try {
      return await this.prisma.attendance.create({
        data: {
          memberId,
          eventId,
          checkInMethod,
        },
        include: {
          event: {
            select: {
              id: true,
              name: true,
              startTime: true,
              endTime: true,
              location: true,
              category: true,
            },
          },
        },
      });
    } catch (error) {
      // Two fast taps can both pass the "already checked in" check above.
      // The database unique constraint (P2002) stops the second one, so we
      // turn only that error into the friendly message. Anything else still
      // throws.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new BadRequestException(
          'You have already checked into this event',
        );
      }
      throw error;
    }
  }

  async manualCheckIn(adminId: string, dto: ManualCheckInDto) {
    await this.assertMemberActive(dto.memberId);

    const result = await this.prisma.attendance.upsert({
      where: {
        memberId_eventId: {
          memberId: dto.memberId,
          eventId: dto.eventId,
        },
      },
      update: {},
      create: {
        memberId: dto.memberId,
        eventId: dto.eventId,
        checkInMethod: 'manual',
      },
    });

    // Invalidate related caches
    this.cache.delPattern('leaderboard:');
    this.cache.delPattern('members:');
    this.cache.del(`user:${dto.memberId}`);

    return result;
  }

  async getEventAttendance(eventId: string) {
    return this.prisma.attendance.findMany({
      where: { eventId },
      include: {
        member: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
          },
        },
      },
      orderBy: { checkedInAt: 'asc' },
    });
  }

  async getMemberHistory(memberId: string, semester?: string) {
    return this.prisma.attendance.findMany({
      where: {
        memberId,
        ...(semester && {
          event: {
            semester,
          },
        }),
      },
      // SECURITY: an explicit select, not `event: true`. Including the whole
      // relation serialised every Event column - qrSecret and checkInCode
      // among them - to any member reading their own attendance history.
      include: {
        event: {
          select: {
            id: true,
            name: true,
            description: true,
            category: true,
            semester: true,
            startTime: true,
            endTime: true,
            location: true,
            isActive: true,
          },
        },
      },
      orderBy: { checkedInAt: 'desc' },
    });
  }

  async getAllAttendance(semester?: string) {
    const records = await this.prisma.attendance.findMany({
      where: semester
        ? {
            event: {
              semester,
            },
          }
        : {},
      include: {
        member: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
          },
        },
        event: {
          select: {
            id: true,
            name: true,
            category: true,
          },
        },
      },
      orderBy: { checkedInAt: 'desc' },
    });

    return records.map((record) => ({
      id: record.id,
      memberId: record.memberId,
      memberName: `${record.member.firstName} ${record.member.lastName}`,
      memberEmail: record.member.email,
      eventId: record.eventId,
      eventName: record.event.name,
      eventType: record.event.category,
      checkInTime: record.checkedInAt.toISOString(),
      checkInMethod: record.checkInMethod.toUpperCase(),
      checkedInBy: undefined, // We don't track who did manual check-ins yet
    }));
  }
}
