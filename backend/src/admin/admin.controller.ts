import { Request, Response } from 'express';
import prisma from '../prisma';

export const updateBuyerKYC = async (req: Request, res: Response) => {
  const user = (req as any).user;
  if (!user || user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Forbidden: Admin access required.' });
  }

  const { id } = req.params;
  const { status } = req.body;

  if (typeof status !== 'boolean') {
    return res.status(400).json({ error: 'Status boolean is required (true or false).' });
  }

  try {
    const buyer = await prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true },
    });

    if (!buyer || buyer.role !== 'BUYER') {
      return res.status(404).json({ error: 'Buyer not found.' });
    }

    const updated = await prisma.user.update({
      where: { id },
      data: { verified_buyer: status },
      select: {
        id: true,
        profile_name: true,
        wallet_address: true,
        verified_buyer: true,
        role: true,
      },
    });

    if (prisma.auditLog?.create) {
      await prisma.auditLog
        .create({
          data: {
            admin_id: user.id,
            action: status ? 'KYC_APPROVED' : 'KYC_REVOKED',
            target_id: updated.id,
            details: { wallet_address: updated.wallet_address, status },
          },
        })
        .catch(() => {});
    }

    console.log(`[Admin] KYC status for ${updated.profile_name} (${updated.wallet_address}) updated to ${status}`);
    return res.json({ success: true, buyer: updated });
  } catch (error: any) {
    console.error('[Admin] Error updating buyer KYC:', error);
    return res.status(500).json({ error: 'Failed to update buyer KYC status.' });
  }
};
