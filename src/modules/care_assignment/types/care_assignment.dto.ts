import { z } from "zod";

export const CreateCareAssignmentSchema = z
  .object({
    // ── Core relations ──
    careAgentId: z.uuid("Invalid care agent ID"),
    careReceiverId: z.uuid("Invalid care receiver ID"),

    // ── Timing ──
    startDate: z.coerce.date(),
    endDate: z.preprocess(
      (val) => (val === "" ? undefined : val),
      z.coerce.date().optional(),
    ),
    startTime: z
      .string()
      .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Invalid start time"),
    endTime: z
      .string()
      .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Invalid end time"),
    frequency: z.enum(["DAILY", "WEEKLY", "BIWEEKLY", "MONTHLY", "ON_DEMAND"]),
    // ── Details ──
    notes: z.string().optional(),
  })
  .refine(
    (data) => {
      if (data.endTime <= data.startTime) {
        return false;
      }
      if (data.endDate) {
        return data.endDate >= data.startDate;
      }
      return true;
    },
    { message: "End date must be on or after start date", path: ["endDate"] },
  );

export const UpdateCareAssignmentSchema = z
  .object(CreateCareAssignmentSchema.shape)
  .omit({ careAgentId: true, careReceiverId: true })
  .extend({
    startTime: z.preprocess(
      (val) => (val === "" || val === undefined ? undefined : val),
      z
        .string()
        .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Invalid start time")
        .optional(),
    ),
    endTime: z.preprocess(
      (val) => (val === "" || val === undefined ? undefined : val),
      z
        .string()
        .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Invalid end time")
        .optional(),
    ),
  })
  .partial()
  .refine(
    (data) =>
      data.startTime === undefined ||
      data.endTime === undefined ||
      data.endTime > data.startTime,
    { message: "End time must be after start time", path: ["endTime"] },
  );

export type CreateCareAssignmentDTO = z.infer<
  typeof CreateCareAssignmentSchema
>;
export type UpdateCareAssignmentDTO = z.infer<
  typeof UpdateCareAssignmentSchema
>;
