import prisma from "../../config/prisma";

export const getDashboardSummary = async () => {
  const [totalStaff, totalClients, totalCareReceivers, totalAssignments] =
    await Promise.all([
      prisma.careAgent.count({ where: { deletedAt: null } }),
      prisma.client.count({ where: { deletedAt: null } }),
      prisma.careReceiver.count({ where: { deletedAt: null } }),
      prisma.careAssignment.count({ where: { deletedAt: null } }),
    ]);

  return {
    totalStaff,
    totalClients,
    totalCareReceivers,
    totalAssignments,
  };
};
