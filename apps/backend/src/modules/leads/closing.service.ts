import { prisma } from '../../plugins/prisma.js';
import { emitLeadUpdated } from '../../plugins/socketio.js';
import { hubspotPipelineService } from '../hubspot/hubspot.pipeline.js';

export interface ClosingConfig {
  defaultCommissionRate: number; // Taux de commission par défaut en % (ex: 5 pour 5%)
  autoAssignEnabled: boolean;    // Attribution automatique à tour de rôle activée
  assignmentMode: 'round_robin' | 'offer_and_round_robin' | 'manual';
  updatedAt?: string;
}

export const DEFAULT_CLOSING_CONFIG: ClosingConfig = {
  defaultCommissionRate: 5,
  autoAssignEnabled: true,
  assignmentMode: 'offer_and_round_robin',
};

const CLOSING_SETTING_KEY = 'closing_config';

export class ClosingService {
  /**
   * Récupère la configuration globale des commissions et de l'attribution des leads.
   */
  public async getClosingConfig(): Promise<ClosingConfig> {
    try {
      const row = await prisma.appSetting.findUnique({ where: { key: CLOSING_SETTING_KEY } });
      if (row && row.value && typeof row.value === 'object') {
        const val = row.value as Record<string, any>;
        return {
          defaultCommissionRate:
            typeof val.defaultCommissionRate === 'number' && !isNaN(val.defaultCommissionRate)
              ? Math.max(0, Math.min(100, val.defaultCommissionRate))
              : DEFAULT_CLOSING_CONFIG.defaultCommissionRate,
          autoAssignEnabled:
            typeof val.autoAssignEnabled === 'boolean'
              ? val.autoAssignEnabled
              : DEFAULT_CLOSING_CONFIG.autoAssignEnabled,
          assignmentMode:
            val.assignmentMode === 'round_robin' ||
            val.assignmentMode === 'offer_and_round_robin' ||
            val.assignmentMode === 'manual'
              ? val.assignmentMode
              : DEFAULT_CLOSING_CONFIG.assignmentMode,
          updatedAt: val.updatedAt,
        };
      }
    } catch {
      // Fallback en cas de base non initialisée (tests unitaires)
    }
    return { ...DEFAULT_CLOSING_CONFIG };
  }

  /**
   * Sauvegarde la configuration des commissions et de l'attribution automatique.
   * Si le taux de commission global change, recalcule optionnellement ou s'applique aux ventes futures.
   */
  public async saveClosingConfig(
    input: Partial<ClosingConfig> & { recalculateExistingCommissions?: boolean },
    actorId?: string
  ): Promise<ClosingConfig> {
    const current = await this.getClosingConfig();
    const nextConfig: ClosingConfig = {
      defaultCommissionRate:
        typeof input.defaultCommissionRate === 'number' && !isNaN(input.defaultCommissionRate)
          ? Math.max(0, Math.min(100, Number(input.defaultCommissionRate)))
          : current.defaultCommissionRate,
      autoAssignEnabled:
        typeof input.autoAssignEnabled === 'boolean' ? input.autoAssignEnabled : current.autoAssignEnabled,
      assignmentMode:
        input.assignmentMode === 'round_robin' ||
        input.assignmentMode === 'offer_and_round_robin' ||
        input.assignmentMode === 'manual'
          ? input.assignmentMode
          : current.assignmentMode,
      updatedAt: new Date().toISOString(),
    };

    await prisma.appSetting.upsert({
      where: { key: CLOSING_SETTING_KEY },
      create: { key: CLOSING_SETTING_KEY, value: nextConfig as any },
      update: { value: nextConfig as any },
    });

    if (input.recalculateExistingCommissions) {
      const convertedLeads = await prisma.lead.findMany({
        where: { isClient: true },
        include: { assignedAgent: true },
      });
      for (const lead of convertedLeads) {
        const rate =
          lead.assignedAgent?.customCommissionRate !== null &&
          lead.assignedAgent?.customCommissionRate !== undefined
            ? lead.assignedAgent.customCommissionRate
            : nextConfig.defaultCommissionRate;
        const amount = lead.closedAmount ?? lead.estimatedAmount ?? 0;
        const commissionAmount = Math.round(Math.max(0, amount) * (rate / 100));
        await prisma.lead.update({
          where: { id: lead.id },
          data: {
            commissionRate: rate,
            commissionAmount,
          },
        });
      }
    }

    await prisma.auditLog
      .create({
        data: {
          actorId: actorId || 'admin',
          action: 'closing.config_updated',
          entityId: CLOSING_SETTING_KEY,
          metadata: nextConfig as any,
        },
      })
      .catch(() => undefined);

    return nextConfig;
  }

  /**
   * Attribue automatiquement un prospect au prochain closer actif à tour de rôle (Round-Robin),
   * en tenant compte des critères d'offres (specialtyOffers) si configurés.
   */
  public async assignNextCloserToLead(leadId: string, offerHint?: string | null): Promise<string | null> {
    try {
      const lead = await prisma.lead.findUnique({ where: { id: leadId } });
      if (!lead || lead.assignedAgentId) {
        return lead?.assignedAgentId || null;
      }

      const config = await this.getClosingConfig();
      if (!config.autoAssignEnabled || config.assignmentMode === 'manual') {
        return null;
      }

      const activeClosers = await prisma.user.findMany({
        where: {
          role: 'agent',
          isActive: true,
        },
        orderBy: [{ lastAssignedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
      });

      if (activeClosers.length === 0) {
        return null;
      }

      let chosenCloser = activeClosers[0];
      const effectiveOffer = (offerHint || lead.recommendedOffer || lead.campaign || '').toLowerCase();

      if (config.assignmentMode === 'offer_and_round_robin' && effectiveOffer) {
        const matchingClosers = activeClosers.filter((c) => {
          const specs = Array.isArray(c.specialtyOffers) ? c.specialtyOffers : [];
          return specs.some((s) => s && effectiveOffer.includes(s.toLowerCase()));
        });
        if (matchingClosers.length > 0) {
          chosenCloser = matchingClosers[0];
        }
      }

      const now = new Date();
      await Promise.all([
        prisma.lead.update({
          where: { id: leadId },
          data: { assignedAgentId: chosenCloser.id },
        }),
        prisma.user.update({
          where: { id: chosenCloser.id },
          data: { lastAssignedAt: now },
        }),
      ]);

      await prisma.auditLog
        .create({
          data: {
            actorId: 'system',
            action: 'lead.auto_assigned',
            entityId: leadId,
            metadata: {
              assignedAgentId: chosenCloser.id,
              closerName: chosenCloser.name,
              mode: config.assignmentMode,
            },
          },
        })
        .catch(() => undefined);

      return chosenCloser.id;
    } catch (err: any) {
      console.warn(`[ClosingService] Erreur attribution automatique pour ${leadId}:`, err.message);
      return null;
    }
  }

  /**
   * Répartit à tour de rôle tous les prospects actuellement sans closer attribué.
   */
  public async distributeUnassignedLeads(actorId?: string): Promise<{ assignedCount: number; closersCount: number }> {
    const activeClosers = await prisma.user.findMany({
      where: { role: 'agent', isActive: true },
      orderBy: [{ lastAssignedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
    });

    if (activeClosers.length === 0) {
      return { assignedCount: 0, closersCount: 0 };
    }

    const unassignedLeads = await prisma.lead.findMany({
      where: { assignedAgentId: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true, recommendedOffer: true, campaign: true },
    });

    if (unassignedLeads.length === 0) {
      return { assignedCount: 0, closersCount: activeClosers.length };
    }

    let assignedCount = 0;
    let rrIndex = 0;

    for (const lead of unassignedLeads) {
      const effectiveOffer = (lead.recommendedOffer || lead.campaign || '').toLowerCase();
      let chosen = activeClosers[rrIndex % activeClosers.length];

      if (effectiveOffer) {
        const matching = activeClosers.filter((c) =>
          (Array.isArray(c.specialtyOffers) ? c.specialtyOffers : []).some(
            (s) => s && effectiveOffer.includes(s.toLowerCase())
          )
        );
        if (matching.length > 0) {
          chosen = matching[assignedCount % matching.length];
        } else {
          rrIndex++;
        }
      } else {
        rrIndex++;
      }

      await prisma.lead.update({
        where: { id: lead.id },
        data: { assignedAgentId: chosen.id },
      });
      assignedCount++;
    }

    const now = new Date();
    await prisma.user.updateMany({
      where: { id: { in: activeClosers.map((c) => c.id) } },
      data: { lastAssignedAt: now },
    });

    await prisma.auditLog
      .create({
        data: {
          actorId: actorId || 'admin',
          action: 'leads.bulk_distributed_round_robin',
          entityId: 'bulk',
          metadata: { assignedCount, closersCount: activeClosers.length },
        },
      })
      .catch(() => undefined);

    return { assignedCount, closersCount: activeClosers.length };
  }

  /**
   * Convertit officiellement un Prospect (Lead) en Client avec validation du montant réellement encaissé
   * et calcul automatique de la commission du closer.
   */
  public async convertLeadToClient(params: {
    leadId: string;
    closedAmount?: number | null;
    commissionRate?: number | null;
    assignedAgentId?: string | null;
    paymentReference?: string | null;
    closingNotes?: string | null;
    recommendedOffer?: string | null;
    actorId?: string;
    actorRole?: string;
  }) {
    const lead = await prisma.lead.findUnique({
      where: { id: params.leadId },
      include: { assignedAgent: true },
    });

    if (!lead) {
      throw new Error('Prospect introuvable');
    }

    const config = await this.getClosingConfig();

    // Déterminer le closer attribué :
    // - Si un assignedAgentId est fourni explicitement, on l'utilise
    // - Sinon on garde celui du lead
    // - Sinon, si c'est un closer qui convertit, on lui attribue le lead
    let targetAgentId =
      params.assignedAgentId !== undefined
        ? params.assignedAgentId
        : lead.assignedAgentId || (params.actorRole === 'agent' ? params.actorId || null : null);

    let targetAgent = lead.assignedAgent;
    if (targetAgentId && targetAgentId !== lead.assignedAgentId) {
      targetAgent = await prisma.user.findUnique({ where: { id: targetAgentId } });
    }

    // Montant réellement encaissé validé (FCFA)
    const rawClosedAmount =
      params.closedAmount !== undefined && params.closedAmount !== null
        ? Number(params.closedAmount)
        : lead.closedAmount ?? lead.estimatedAmount ?? 0;
    const closedAmount = Math.max(0, Math.round(isNaN(rawClosedAmount) ? 0 : rawClosedAmount));

    // Taux de commission (%)
    const effectiveRate =
      params.commissionRate !== undefined && params.commissionRate !== null && !isNaN(Number(params.commissionRate))
        ? Math.max(0, Math.min(100, Number(params.commissionRate)))
        : targetAgent?.customCommissionRate !== null && targetAgent?.customCommissionRate !== undefined
        ? targetAgent.customCommissionRate
        : config.defaultCommissionRate;

    // Calcul automatique de la commission acquise (FCFA)
    const commissionAmount = Math.round(closedAmount * (effectiveRate / 100));

    const updated = await prisma.lead.update({
      where: { id: lead.id },
      data: {
        isClient: true,
        convertedAt: lead.convertedAt || new Date(),
        convertedById: params.actorId || 'system',
        closedAmount,
        commissionRate: effectiveRate,
        commissionAmount,
        paymentReference:
          params.paymentReference !== undefined ? params.paymentReference : lead.paymentReference,
        closingNotes: params.closingNotes !== undefined ? params.closingNotes : lead.closingNotes,
        recommendedOffer:
          params.recommendedOffer !== undefined && params.recommendedOffer
            ? params.recommendedOffer
            : lead.recommendedOffer,
        assignedAgentId: targetAgentId,
        conversationStage: 'CUSTOMER',
        leadStatus: 'Client converti',
        nextStep: 'Client confirmé',
        followUpPaused: true,
      },
      include: {
        assignedAgent: {
          select: { id: true, name: true, email: true, role: true, customCommissionRate: true },
        },
      },
    });

    // Annuler les relances automatiques en attente puisque le client a payé
    await prisma.followUp
      .updateMany({
        where: { leadId: lead.id, status: 'pending', type: 'auto' },
        data: { status: 'cancelled', error: 'Prospect converti en Client' },
      })
      .catch(() => undefined);

    await prisma.auditLog
      .create({
        data: {
          actorId: params.actorId || 'system',
          action: 'lead.converted_to_client',
          entityId: lead.id,
          metadata: {
            closedAmount,
            estimatedAmount: lead.estimatedAmount,
            commissionRate: effectiveRate,
            commissionAmount,
            assignedAgentId: targetAgentId,
            paymentReference: params.paymentReference || null,
          },
        },
      })
      .catch(() => undefined);

    // Si synchronisé avec HubSpot, faire évoluer la transaction vers GAGNEE (6443559120)
    if (lead.hubspotContactId && hubspotPipelineService.isPipelineSyncEnabled()) {
      (async () => {
        try {
          const ensured = await hubspotPipelineService.ensureDealForRequest({
            leadId: lead.id,
            contactId: lead.hubspotContactId!,
          });
          await hubspotPipelineService.transitionRequestStage({
            requestKey: ensured.requestKey,
            targetStage: 'GAGNEE',
            paymentVerified: true,
            paymentVerifiedBy: params.actorId || 'closer',
            paymentReference: params.paymentReference || `CA-${closedAmount}-FCFA`,
            bookingConfirmed: true,
          });
        } catch (err: any) {
          console.warn(`[ClosingService] Sync HubSpot GAGNEE non bloquante pour ${lead.id}:`, err.message);
        }
      })();
    }

    emitLeadUpdated(updated);
    return updated;
  }

  /**
   * Annule la conversion en client et repasse la fiche en statut Prospect (Opportunité chaude).
   */
  public async revertClientToProspect(leadId: string, actorId?: string) {
    const updated = await prisma.lead.update({
      where: { id: leadId },
      data: {
        isClient: false,
        convertedAt: null,
        convertedById: null,
        closedAmount: null,
        commissionRate: null,
        commissionAmount: null,
        conversationStage: 'CONVERSION',
        leadStatus: 'Opportunite chaude',
        nextStep: 'Paiement',
      },
      include: {
        assignedAgent: {
          select: { id: true, name: true, email: true },
        },
      },
    });

    await prisma.auditLog
      .create({
        data: {
          actorId: actorId || 'system',
          action: 'lead.reverted_to_prospect',
          entityId: leadId,
        },
      })
      .catch(() => undefined);

    emitLeadUpdated(updated);
    return updated;
  }

  /**
   * Calcule en temps réel les KPIs de performance commerciale (globaux et par closer) :
   * - Nombre total de prospects attribués / reçus
   * - Nombre de ventes conclues (clients convertis)
   * - Taux de conversion (%)
   * - Cumul du chiffre d'affaires généré (montant réalisé vs montant estimé)
   * - Cumul total des commissions acquises
   */
  public async getClosersPerformance(options?: { closerId?: string }) {
    const config = await this.getClosingConfig();
    const whereLead: any = options?.closerId ? { assignedAgentId: options.closerId } : {};

    const [closers, allLeads] = await Promise.all([
      prisma.user.findMany({
        where: options?.closerId ? { id: options.closerId } : { role: 'agent' },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isActive: true,
          customCommissionRate: true,
          specialtyOffers: true,
          lastAssignedAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.lead.findMany({
        where: whereLead,
        select: {
          id: true,
          assignedAgentId: true,
          isClient: true,
          conversationStage: true,
          leadStatus: true,
          estimatedAmount: true,
          closedAmount: true,
          commissionRate: true,
          commissionAmount: true,
          convertedAt: true,
        },
      }),
    ]);

    const computeMetrics = (leadsSubset: typeof allLeads, effectiveRate: number) => {
      const totalProspects = leadsSubset.length;
      const convertedLeads = leadsSubset.filter(
        (l) => l.isClient || l.conversationStage === 'CUSTOMER' || l.leadStatus === 'Client converti'
      );
      const salesCount = convertedLeads.length;
      const conversionRate = totalProspects > 0 ? Number(((salesCount / totalProspects) * 100).toFixed(1)) : 0;

      const estimatedRevenueFcfa = leadsSubset.reduce((sum, l) => sum + (l.estimatedAmount || 0), 0);
      const realizedRevenueFcfa = convertedLeads.reduce(
        (sum, l) => sum + (l.closedAmount ?? l.estimatedAmount ?? 0),
        0
      );
      const totalCommissionFcfa = convertedLeads.reduce((sum, l) => {
        if (typeof l.commissionAmount === 'number') return sum + l.commissionAmount;
        const amt = l.closedAmount ?? l.estimatedAmount ?? 0;
        const r = l.commissionRate ?? effectiveRate;
        return sum + Math.round(amt * (r / 100));
      }, 0);

      return {
        totalProspects,
        salesCount,
        conversionRate,
        estimatedRevenueFcfa,
        realizedRevenueFcfa,
        totalCommissionFcfa,
      };
    };

    const globalMetrics = computeMetrics(allLeads, config.defaultCommissionRate);
    const unassignedLeads = allLeads.filter((l) => !l.assignedAgentId);

    const byCloser = closers.map((closer) => {
      const closerLeads = allLeads.filter((l) => l.assignedAgentId === closer.id);
      const rate =
        closer.customCommissionRate !== null && closer.customCommissionRate !== undefined
          ? closer.customCommissionRate
          : config.defaultCommissionRate;
      const metrics = computeMetrics(closerLeads, rate);
      return {
        closer: {
          id: closer.id,
          name: closer.name,
          email: closer.email,
          role: closer.role,
          isActive: closer.isActive,
          commissionRate: rate,
          customCommissionRate: closer.customCommissionRate,
          specialtyOffers: closer.specialtyOffers || [],
          lastAssignedAt: closer.lastAssignedAt,
        },
        ...metrics,
      };
    });

    return {
      config,
      summary: {
        ...globalMetrics,
        unassignedProspectsCount: unassignedLeads.length,
        activeClosersCount: closers.filter((c) => c.isActive).length,
        totalClosersCount: closers.length,
      },
      closers: byCloser,
    };
  }
}

export const closingService = new ClosingService();
