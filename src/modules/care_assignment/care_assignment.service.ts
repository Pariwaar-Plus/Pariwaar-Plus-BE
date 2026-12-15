import {
  AssignmentFrequency,
  CareAssignment,
  CareAssignmentSchedule,
  Prisma,
  Role,
  User,
  VisitLog,
} from "@prisma/client";
import prisma from "../../config/prisma";
import {
  CreateCareAssignmentDTO,
  UpdateCareAssignmentDTO,
} from "./types/care_assignment.dto";
import { NotFoundError } from "../../../lib/error/NotfoundError";
import { AppError } from "../../../lib/error/error";
import { getCareAgentByUserId } from "../care_agent/care_agent.service";

type ScheduleInterval = Pick<
  CareAssignmentSchedule,
  "startDate" | "endDate" | "startTime" | "endTime" | "frequency"
>;

const DAY_MS = 24 * 60 * 60 * 1000;
const GREGORIAN_CYCLE_DAYS = 146097;

const dateOnly = (date: Date) =>
  new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );

const nextDateOnly = (date: Date) => {
  const next = dateOnly(date);
  next.setUTCDate(next.getUTCDate() + 1);
  return next;
};

const nextOccurrenceDate = (date: Date, frequency: AssignmentFrequency) => {
  const next = dateOnly(date);
  switch (frequency) {
    case "DAILY":
      next.setUTCDate(next.getUTCDate() + 1);
      break;
    case "WEEKLY":
      next.setUTCDate(next.getUTCDate() + 7);
      break;
    case "BIWEEKLY":
      next.setUTCDate(next.getUTCDate() + 14);
      break;
    case "MONTHLY":
      next.setUTCMonth(next.getUTCMonth() + 1);
      break;
    case "ON_DEMAND":
      return null;
  }
  return next;
};

const firstOccurrenceOnOrAfter = (schedule: ScheduleInterval, date: Date) => {
  let occurrence = dateOnly(schedule.startDate);
  const target = dateOnly(date);

  if (schedule.frequency === "ON_DEMAND") {
    return occurrence >= target ? occurrence : null;
  }

  while (occurrence < target) {
    occurrence = nextOccurrenceDate(occurrence, schedule.frequency)!;
  }
  return occurrence;
};

const schedulesShareOccurrenceDate = (
  first: ScheduleInterval,
  second: ScheduleInterval,
) => {
  const overlapStart = new Date(
    Math.max(
      dateOnly(first.startDate).getTime(),
      dateOnly(second.startDate).getTime(),
    ),
  );
  const rangeEnds = [first.endDate, second.endDate]
    .filter((date): date is Date => date !== null)
    .map(dateOnly);
  const searchEnd = new Date(
    overlapStart.getTime() + GREGORIAN_CYCLE_DAYS * DAY_MS,
  );
  const overlapEnd = new Date(
    Math.min(searchEnd.getTime(), ...rangeEnds.map((date) => date.getTime())),
  );

  if (overlapStart > overlapEnd) {
    return false;
  }

  let firstOccurrence = firstOccurrenceOnOrAfter(first, overlapStart);
  let secondOccurrence = firstOccurrenceOnOrAfter(second, overlapStart);

  while (
    firstOccurrence &&
    secondOccurrence &&
    firstOccurrence <= overlapEnd &&
    secondOccurrence <= overlapEnd
  ) {
    if (firstOccurrence.getTime() === secondOccurrence.getTime()) {
      return true;
    } else if (firstOccurrence < secondOccurrence) {
      firstOccurrence = nextOccurrenceDate(firstOccurrence, first.frequency);
    } else {
      secondOccurrence = nextOccurrenceDate(secondOccurrence, second.frequency);
    }
  }

  return false;
};

const schedulesOverlap = (first: ScheduleInterval, second: ScheduleInterval) =>
  !!first.startTime &&
  !!first.endTime &&
  !!second.startTime &&
  !!second.endTime &&
  first.startTime < second.endTime &&
  first.endTime > second.startTime &&
  schedulesShareOccurrenceDate(first, second);

const assertNoScheduleOverlap = async (
  tx: Prisma.TransactionClient,
  careAgentId: string,
  candidate: ScheduleInterval,
  excludeAssignmentId?: string,
  rejectUnscheduledLegacy: boolean = false,
) => {
  const schedules = await tx.careAssignmentSchedule.findMany({
    where: {
      ...(excludeAssignmentId && {
        assignmentId: { not: excludeAssignmentId },
      }),
      deletedAt: null,
      assignment: { careAgentId, status: "ACTIVE", deletedAt: null },
    },
    select: {
      startDate: true,
      endDate: true,
      startTime: true,
      endTime: true,
      frequency: true,
    },
  });

  if (schedules.some((schedule) => schedulesOverlap(candidate, schedule))) {
    throw new AppError(
      "This care agent already has an appointment during that time.",
      409,
    );
  }

  if (
    rejectUnscheduledLegacy &&
    schedules.some(
      (schedule) =>
        (!schedule.startTime || !schedule.endTime) &&
        schedulesShareOccurrenceDate(candidate, schedule),
    )
  ) {
    throw new AppError(
      "Add times to the care agent's existing overlapping assignment before scheduling another appointment.",
      409,
    );
  }
};

export const createCareAssignment = async (data: CreateCareAssignmentDTO) => {
  const {
    careAgentId,
    careReceiverId,
    frequency,
    startDate: newStartDate,
    endDate: newEndDate,
    startTime,
    endTime,
    notes,
  } = data;

  // Optional: validate existence (recommended in real apps)
  const [agent, receiver] = await Promise.all([
    prisma.careAgent.findUnique({ where: { id: careAgentId } }),
    prisma.careReceiver.findUnique({ where: { id: careReceiverId } }),
  ]);

  if (!agent) {
    throw new Error("Care agent not found");
  }

  if (!receiver) {
    throw new Error("Care receiver not found");
  }

  return prisma.$transaction(async (tx) => {
    await assertNoScheduleOverlap(
      tx,
      careAgentId,
      {
        startDate: newStartDate,
        endDate: newEndDate ?? null,
        startTime,
        endTime,
        frequency,
      },
      undefined,
      true,
    );

    const existingAssignment = await tx.careAssignment.findUnique({
      where: {
        careAgentId_careReceiverId: {
          careAgentId,
          careReceiverId,
        },
      },
    });

    const assignment = existingAssignment
      ? await tx.careAssignment.update({
          where: { id: existingAssignment.id },
          data: {
            status: "ACTIVE",
            notes,
            deletedAt: null,
          },
        })
      : await tx.careAssignment.create({
          data: {
            careAgentId,
            careReceiverId,
            status: "ACTIVE",
            notes,
          },
        });

    await tx.careAssignmentSchedule.create({
      data: {
        assignmentId: assignment.id,
        startDate: newStartDate,
        endDate: newEndDate,
        startTime,
        endTime,
        frequency,
      },
    });

    return assignment;
  });
};

// const getScheduleData = async (assignments: CareAssignment[]) => {
//   const now = new Date();
//   const assignmentIds = assignments.map((a) => a.id)
//   //fetch all schedules
//   const schedules = await prisma.careAssignmentSchedule.findMany({
//     where: {
//       assignmentId: { in: assignmentIds },
//       deletedAt: null,
//       startDate: { lte: now },
//       OR: [
//         { endDate: null },
//         { endDate: { gte: now } },
//       ],
//     },
//     orderBy: {
//       startDate: "desc",
//     },
//   });

//   const scheduleMap = new Map<string, CareAssignmentSchedule>();

//   for (const s of schedules) {
//     if (!scheduleMap.has(s.assignmentId)) {
//       scheduleMap.set(s.assignmentId, s);
//     }
//   }

//   //fetch visited dates
//   const visits = await getVisitByAssignmentAndSchedule(assignmentIds, now)

//   const visitMap = new Map<string, VisitLog[]>();

//   for (const visit of visits) {
//     const arr = visitMap.get(visit.assignmentId) ?? [];
//     arr.push(visit);
//     visitMap.set(visit.assignmentId, arr);
//   }

//   const result = assignments.map((a) => {
//     const schedule = scheduleMap.get(a.id);
//     const assignmentVisits = visitMap.get(a.id) ?? [];
//     const existingVisits = new Set(
//       assignmentVisits.map(v => v.scheduledAt.toISOString().split("T")[0])
//     );

//     const nextVisit = generateNextVisits(
//       schedule!,
//       existingVisits,
//       now,
//       1
//     );

//     return {
//       ...a,
//       schedule: {
//         frequency: schedule?.frequency,
//         nextVisit,
//       }
//     };
//   });

//   return result

// }

function getNextDate(date: Date, frequency: AssignmentFrequency) {
  const d = dateOnly(date);

  switch (frequency) {
    case "DAILY":
      d.setUTCDate(d.getUTCDate() + 1);
      break;

    case "WEEKLY":
      d.setUTCDate(d.getUTCDate() + 7);
      break;

    case "BIWEEKLY":
      d.setUTCDate(d.getUTCDate() + 14);
      break;

    case "MONTHLY":
      d.setUTCMonth(d.getUTCMonth() + 1);
      break;
  }

  return d;
}

function generateNextVisits(
  schedule: CareAssignmentSchedule,
  visitedSet: Set<string>,
  fromDate: Date,
  limit: number,
) {
  const result = [];

  let currentDate = new Date(fromDate);
  currentDate.setDate(currentDate.getDate() + 1);

  let cursor = new Date(
    Math.max(currentDate.getTime(), schedule.startDate.getTime()),
  );

  while (cursor <= (schedule.endDate ?? Infinity) && result.length < limit) {
    const key = cursor.toISOString();

    if (!visitedSet.has(key)) {
      result.push({
        scheduledDate: new Date(cursor),
        assignmentId: schedule.assignmentId,
        status: "SCHEDULED",
      });
    } else {
      //TODO
    }

    cursor = getNextDate(cursor, schedule.frequency);
  }

  // if (result.length >= limit) break;

  return result.slice(0, limit);
}

function generateNextVisit(
  schedule: CareAssignmentSchedule,
  now: Date,
): Date | null {
  if (schedule.frequency === "ON_DEMAND") {
    if (schedule.endDate && schedule.startDate > schedule.endDate) {
      return null;
    }
    return schedule.startDate;
  }

  let cursor = dateOnly(schedule.startDate);
  const today = dateOnly(now);

  // Advance until the occurrence is today or in the future
  while (cursor < today) {
    cursor = getNextDate(cursor, schedule.frequency);
  }

  if (schedule.endDate && cursor > schedule.endDate) {
    return null;
  }

  return cursor;
}

export const getAssignmentByCareReceiver = async (
  user: any,
  careReceiverId: string,
) => {
  let filter: any = {};
  if (user) {
    if (user.role === Role.ADMIN) {
      if (careReceiverId) {
        filter.careReceiverId = careReceiverId;
      }
    }

    if (user.role === Role.CARE_AGENT) {
      const careAgent = await getCareAgentByUserId(user.id);
      if (careAgent) {
        filter.careAgentId = careAgent.id;
        filter.status = "ACTIVE";
      }
    }
  }

  const assignments = await prisma.careAssignment.findMany({
    where: {
      ...filter,
      deletedAt: null,
    },

    include: {
      careAgent: {
        select: {
          user: { select: { name: true, email: true } },
          employeeId: true,
        },
      },
      careReceiver: { select: { name: true, city: true } },
    },
  });
  const now = new Date();

  const schedules = await prisma.careAssignmentSchedule.findMany({
    where: {
      assignmentId: {
        in: assignments.map((a) => a.id),
      },
      deletedAt: null,
      OR: [{ endDate: null }, { endDate: { gte: dateOnly(now) } }],
    },
  });
  const scheduleMap = new Map(schedules.map((s) => [s.assignmentId, s]));

  const assignmentIds = assignments.map((a) => a.id);

  // const recentVisits = await prisma.$queryRaw`
  //   SELECT *
  //   FROM (
  //     SELECT
  //       v.*,
  //       ROW_NUMBER() OVER (
  //         PARTITION BY v."assignmentId"
  //         ORDER BY v."visitedAt" DESC
  //       ) as rn
  //     FROM "Visit" v
  //     WHERE
  //       v."status" = 'COMPLETED'
  //       AND v."deletedAt" IS NULL
  //       AND v."assignmentId" = ANY(${assignmentIds})
  //   ) ranked
  //   WHERE rn <= 4;
  // `;

  const visits = await prisma.visitLog.findMany({
    where: {
      assignmentId: {
        in: assignments.map((a) => a.id),
      },
      // status: "COMPLETED",
      deletedAt: null,
    },
    orderBy: {
      scheduledAt: "desc",
    },
  });

  const visitMap = new Map<string, VisitLog[]>();

  for (const visit of visits) {
    const arr = visitMap.get(visit.assignmentId) ?? [];

    if (arr.length < 4) {
      arr.push(visit);
    }

    visitMap.set(visit.assignmentId, arr);
  }
  return assignments.map((assignment) => {
    const schedule = scheduleMap.get(assignment.id);

    return {
      ...assignment,

      schedule: {
        frequency: schedule?.frequency,
        nextVisit: schedule ? generateNextVisit(schedule, now) : null,
        recentVisits: visitMap.get(assignment.id) ?? [],
        startDate: schedule?.startDate,
        endDate: schedule?.endDate,
        startTime: schedule?.startTime,
        endTime: schedule?.endTime,
      },
    };
  });
  // const scheduleData = await getScheduleData(assignments)
  // return scheduleData
};

export const updateCareAssignment = async (
  assignmentId: string,
  data: UpdateCareAssignmentDTO,
) => {
  const existing = await prisma.careAssignment.findUnique({
    where: { id: assignmentId },
    select: { id: true, careAgentId: true, deletedAt: true },
  });

  if (!existing || existing.deletedAt) {
    throw new NotFoundError("Care assignment not found");
  }

  const result = await prisma.$transaction(async (tx) => {
    let resultSchedule;

    const schedule = await tx.careAssignmentSchedule.findFirst({
      where: {
        assignmentId,
        deletedAt: null,
        OR: [{ endDate: null }, { endDate: { gte: dateOnly(new Date()) } }],
      },
    });

    if (!schedule) {
      throw new NotFoundError("Active schedule not found");
    }

    const targetSchedule: ScheduleInterval = {
      startDate: data.startDate ?? schedule.startDate,
      endDate: data.endDate === undefined ? schedule.endDate : data.endDate,
      startTime: data.startTime ?? schedule.startTime,
      endTime: data.endTime ?? schedule.endTime,
      frequency: data.frequency ?? schedule.frequency,
    };
    if (
      targetSchedule.endDate &&
      dateOnly(targetSchedule.endDate) < dateOnly(targetSchedule.startDate)
    ) {
      throw new AppError(
        "Assignment end date must be on or after its start date.",
        400,
      );
    }

    const scheduleChanged =
      data.frequency !== undefined ||
      data.startDate !== undefined ||
      data.endDate !== undefined ||
      data.startTime !== undefined ||
      data.endTime !== undefined;

    if (scheduleChanged) {
      if (!targetSchedule.startTime || !targetSchedule.endTime) {
        throw new AppError(
          "Appointment start and end times are required.",
          400,
        );
      }
      if (targetSchedule.endTime <= targetSchedule.startTime) {
        throw new AppError(
          "Appointment end time must be after its start time.",
          400,
        );
      }
      await assertNoScheduleOverlap(
        tx,
        existing.careAgentId,
        targetSchedule,
        assignmentId,
      );
    }

    // frequency changed
    if (data.frequency && data.frequency !== schedule.frequency) {
      await tx.careAssignmentSchedule.update({
        where: {
          id: schedule.id,
        },
        data: {
          endDate: new Date(),
        },
      });

      resultSchedule = await tx.careAssignmentSchedule.create({
        data: {
          assignmentId,
          startDate: targetSchedule.startDate,
          endDate: targetSchedule.endDate,
          startTime: targetSchedule.startTime,
          endTime: targetSchedule.endTime,
          frequency: data.frequency,
        },
      });

      await tx.visitLog.updateMany({
        where: {
          assignmentId,
          scheduledAt: {
            gte: new Date(),
          },
        },
        data: {
          deletedAt: new Date(),
        },
      });
    }

    // schedule dates or times changed
    else if (scheduleChanged) {
      resultSchedule = await tx.careAssignmentSchedule.update({
        where: {
          id: schedule.id,
        },
        data: {
          ...(data.startDate !== undefined && {
            startDate: data.startDate,
          }),
          ...(data.endDate !== undefined && {
            endDate: data.endDate,
          }),
          ...(data.startTime !== undefined && {
            startTime: data.startTime,
          }),
          ...(data.endTime !== undefined && {
            endTime: data.endTime,
          }),
        },
      });

      if (data.endDate !== undefined) {
        await tx.visitLog.updateMany({
          where: {
            assignmentId,
            scheduledAt: {
              gte: nextDateOnly(data.endDate),
            },
          },
          data: {
            deletedAt: new Date(),
          },
        });
      }
    }

    // assignment fields
    // if (data.notes !== undefined) {
    const updated = await tx.careAssignment.update({
      where: {
        id: assignmentId,
      },
      data: {
        ...(data.notes != undefined && { notes: data.notes }),
      },
    });
    // }
    return { ...updated, schedule: resultSchedule };
  });

  return result;
};

export const deleteCareAssignmment = async (careAssignmentId: string) => {
  // 1. Verify agent existence and get userId
  const assignment = await prisma.careAssignment.findUnique({
    where: { id: careAssignmentId },
  });

  if (!assignment) throw new NotFoundError("Care assignment not found");

  return await prisma.$transaction(async (tx) => {
    const now = new Date();

    const assignment = await tx.careAssignment.update({
      where: {
        id: careAssignmentId,
      },
      data: {
        deletedAt: now,
        status: "INACTIVE",
      },
    });

    await tx.careAssignmentSchedule.updateMany({
      where: {
        assignmentId: assignment.id,
        deletedAt: null,
      },
      data: {
        deletedAt: now,
      },
    });
  });
};
