import { Router } from "express";
import { Role } from "@prisma/client";
import { authMiddleware } from "../../middlewares/auth.middleware";
import { authorizeRoles } from "../../middlewares/role.middleware";
import { getDashboardSummary } from "./dashboard.controller";

const router = Router();

router.get(
  "/summary",
  authMiddleware,
  authorizeRoles(Role.ADMIN),
  getDashboardSummary,
);

export default router;
