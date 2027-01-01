"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Folder, FileText, Plus, Search, ShieldCheck, Loader2, AlertCircle, Download } from "lucide-react";
import { motion } from "framer-motion";
import { useAuth } from "@/context/AuthContext";
import { useLanguage } from "@/context/LanguageContext";
import CaseEvidencePanel from "@/components/dashboard/CaseEvidencePanel";
import { normalizeFollowUpChecklistState } from "@/lib/cases-checklist";
import { evidenceUploadsEnabled } from "@/lib/evidence-uploads";
import { getClient } from "@/lib/client";
import type { Case, Protocol } from "@/lib/database.types";
import {
  buildComplianceCaseTimeline,
  deriveChecklistProgress,
  type CaseDeadlineStatus,
  type ComplianceCaseInput,
  type ComplianceCaseViewModel,
} from "@/lib/case-timeline";
import {
  buildVaultCreateProjectHref,
  getVaultEmptyState,
  parseVaultEvidenceHandoff,
  parseVaultTab,
  type VaultEmptyStateAction,
  type VaultTab,
} from "@/lib/vault";
import { buildCaseHandoffHref } from "@/lib/case-handoff";
import {
  buildVaultAuditCsv,
  vaultAuditCsvFilename,
  type VaultAuditCsvLabels,
} from "@/lib/vault-audit-export";
import type { TranslationKey } from "@/locales";

interface VaultProjectCard {
  id: string;
  name: string;
  status: "active" | "review" | "archived";
  restoredStatus: "active" | "review";
  restoredPrefillTriage: boolean;
  docs: number;
  compliance: number;
  checklistCompleted: number;
  checklistTotal: number;
  auditMissingLabelKeys: TranslationKey[];
  legalStatus: CaseDeadlineStatus | null;
  legalRegime: ComplianceCaseViewModel["regime"] | null;
  daysToDeadline: number | null;
  timelineInput: ComplianceCaseInput;
  updatedAt: number;
  sourceUpdatedAt: string | null;
  archived: boolean;
  prefillTriage: boolean;
}

const statusLabelKey: Record<VaultProjectCard["status"], TranslationKey> = {
  active: "vault-status-active",
  review: "vault-status-review",
  archived: "vault-status-archived",
};

const statusClass: Record<VaultProjectCard["status"], string> = {
  active: "text-emerald-300 bg-emerald-400/10",
  review: "text-yellow-300 bg-yellow-400/10",
  archived: "text-slate-300 bg-white/10",
};

const legalStatusLabelKey: Record<CaseDeadlineStatus, TranslationKey> = {
  ok: "cases-status-on-track",
  warning: "cases-status-attention",
  urgent: "cases-status-urgent",
  expired: "cases-status-expired",
  "immediate-notice": "cases-status-immediate-notice",
};

const legalNextActionKey: Record<CaseDeadlineStatus, TranslationKey> = {
  ok: "cases-next-action-ok",
  warning: "cases-next-action-warning",
  urgent: "cases-next-action-urgent",
  expired: "cases-next-action-expired",
  "immediate-notice": "cases-next-action-immediate-notice",
};

function interpolateTranslation(template: string, params?: Record<string, string>) {
  if (!params) return template;

  return Object.entries(params).reduce(
    (result, [key, value]) => result.replaceAll(`{${key}}`, value),
    template
  );
}

function formatRelativeUpdate(timestamp: number, lang: string): string {
  const now = Date.now();
  const diffMs = Math.max(0, now - timestamp);

  const minuteMs = 1000 * 60;
  const hourMs = minuteMs * 60;
  const dayMs = hourMs * 24;
  const weekMs = dayMs * 7;
  const relativeTime = new Intl.RelativeTimeFormat(lang, { numeric: "auto", style: "short" });

  if (diffMs < hourMs) {
    return relativeTime.format(-Math.max(1, Math.floor(diffMs / minuteMs)), "minute");
  }

  if (diffMs < dayMs) {
    return relativeTime.format(-Math.max(1, Math.floor(diffMs / hourMs)), "hour");
  }

  if (diffMs < weekMs) {
    return relativeTime.format(-Math.max(1, Math.floor(diffMs / dayMs)), "day");
  }

  return relativeTime.format(-Math.max(1, Math.floor(diffMs / weekMs)), "week");
}

function getLocalizedCountdownLabel(
  context: Pick<VaultProjectCard, "legalRegime" | "daysToDeadline">,
  t: (key: TranslationKey) => string
): string {
  if (context.legalRegime === "old" || context.daysToDeadline === null) {
    return t("cases-countdown-notify-immediately");
  }

  const days = context.daysToDeadline;
  if (days < 0) {
    return days === -1
      ? t("cases-countdown-one-day-overdue")
      : `${Math.abs(days)} ${t("cases-countdown-days-overdue-suffix")}`;
  }
  if (days === 0) return t("cases-countdown-due-today");
  if (days === 1) return t("cases-countdown-one-day-left");
  return `${days} ${t("cases-countdown-days-left-suffix")}`;
}

export default function TechVault() {
  const { user, isLoading: authLoading } = useAuth();
  const userId = user?.id ?? null;
  const { lang, t } = useLanguage();
  const api = useMemo(() => getClient(), []);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [activeTab, setActiveTab] = useState<VaultTab>(() => parseVaultTab(searchParams.get("tab")));
  const [query, setQuery] = useState(() => searchParams.get("q") ?? "");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<TranslationKey | null>(null);
  const [statusMutationErrors, setStatusMutationErrors] = useState<Record<string, TranslationKey>>({});
  const [statusMutationFeedback, setStatusMutationFeedback] = useState<{
    projectId: string;
    projectName: string;
    key: TranslationKey;
  } | null>(null);
  const [statusMutationProjectIds, setStatusMutationProjectIds] = useState<string[]>([]);
  const [projects, setProjects] = useState<VaultProjectCard[]>([]);
  const initialEvidenceHandoff = parseVaultEvidenceHandoff(searchParams.get("case"), searchParams.get("evidence"));
  const [pendingEvidenceHandoff, setPendingEvidenceHandoff] = useState<{
    caseId: string;
    userId: string;
  } | null>(() => initialEvidenceHandoff && userId ? { ...initialEvidenceHandoff, userId } : null);
  const [evidenceHandoff, setEvidenceHandoff] = useState<{
    caseId: string;
    userId: string;
    activate: boolean;
  } | null>(null);
  const [mutationRefreshPending, setMutationRefreshPending] = useState(false);
  const [auditExportPending, setAuditExportPending] = useState(false);
  const [auditExportFeedback, setAuditExportFeedback] = useState<TranslationKey | null>(null);
  const latestFetchIdRef = useRef(0);
  const pendingStatusMutationProjectIdsRef = useRef<Set<string>>(new Set());
  const statusMutationRefreshProjectIdsRef = useRef<Set<string>>(new Set());
  const ambiguousStatusExpectedRef = useRef<Map<string, VaultProjectCard["status"]>>(new Map());
  const mutationRefreshPendingRef = useRef(false);
  const hasLoadedProjectsRef = useRef(false);
  const lastSuccessfulUserIdRef = useRef<string | null>(null);
  const currentUserIdRef = useRef<string | null>(user?.id ?? null);
  const evidenceHandoffUserIdRef = useRef<string | null>(user?.id ?? null);
  const activeTabRef = useRef(activeTab);
  const queryRef = useRef(query);
  const skipNextUrlWriteRef = useRef(false);
  const auditExportInFlightRef = useRef(false);
  const auditExportRequestIdRef = useRef(0);
  const auditExportFeedbackTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(false);
  const evidenceIntentUrlRef = useRef<{ search: string; userId: string | null } | null>(
    initialEvidenceHandoff
      ? { search: searchParams.toString(), userId }
      : null
  );
  const evidenceHandoffCleanSearchRef = useRef<string | null>(null);

  currentUserIdRef.current = user?.id ?? null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      auditExportRequestIdRef.current += 1;
      auditExportInFlightRef.current = false;
      if (auditExportFeedbackTimerRef.current) {
        window.clearTimeout(auditExportFeedbackTimerRef.current);
        auditExportFeedbackTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    auditExportRequestIdRef.current += 1;
    auditExportInFlightRef.current = false;
    pendingStatusMutationProjectIdsRef.current.clear();
    statusMutationRefreshProjectIdsRef.current.clear();
    ambiguousStatusExpectedRef.current.clear();
    mutationRefreshPendingRef.current = false;
    setStatusMutationProjectIds([]);
    setMutationRefreshPending(false);
    setAuditExportPending(false);
    setAuditExportFeedback(null);
    if (evidenceHandoffUserIdRef.current !== userId) {
      evidenceHandoffUserIdRef.current = userId;
      evidenceHandoffCleanSearchRef.current = null;
      setPendingEvidenceHandoff(null);
      setEvidenceHandoff(null);
    }
    if (auditExportFeedbackTimerRef.current) {
      window.clearTimeout(auditExportFeedbackTimerRef.current);
      auditExportFeedbackTimerRef.current = null;
    }
  }, [userId]);

  const runRefresh = useCallback(async function refreshVault(fetchId: number) {
    if (!user) {
      hasLoadedProjectsRef.current = false;
      lastSuccessfulUserIdRef.current = null;
      setError(null);
      setProjects([]);
      setStatusMutationFeedback(null);
      setLoading(false);
      return;
    }

    setError(null);
    const handleRefreshFailure = () => {
      const isInitialLoad = !hasLoadedProjectsRef.current || lastSuccessfulUserIdRef.current !== user.id;
      const isPostMutationRefresh = mutationRefreshPendingRef.current;

      if (isInitialLoad || isPostMutationRefresh) {
        setError("vault-error-load");
      }
      if (isInitialLoad) {
        setProjects([]);
        setStatusMutationFeedback(null);
      }
      setLoading(false);
    };
    try {
      // Read both collections in one PostgreSQL statement so every row belongs
      // to the same MVCC snapshot even while another client creates records.
      const { data: snapshotData, error: snapshotError } = await api.rpc("get_vault_audit_snapshot");
      if (snapshotError) throw snapshotError;
      if (fetchId !== latestFetchIdRef.current) return;

      const snapshot = snapshotData as {
        cases?: Array<Omit<Case, "updated_at"> & { updated_at: string | null }>;
        protocols?: Array<Pick<Protocol, "id" | "case_id" | "project_name">>;
      } | null;
      if (!snapshot || !Array.isArray(snapshot.cases) || !Array.isArray(snapshot.protocols)) {
        throw new Error("Invalid Vault audit snapshot");
      }
      const loadedCases = snapshot.cases;
      const loadedProtocols = snapshot.protocols;

      const dbCases = [...loadedCases].sort((left, right) =>
        new Date(right.updated_at ?? right.created_at).getTime() - new Date(left.updated_at ?? left.created_at).getTime()
        || left.id.localeCompare(right.id)
      );
      const protocols = loadedProtocols;

      const timeline = buildComplianceCaseTimeline(
        dbCases.map((c) => ({
          id: c.id,
          projectName: c.project_name,
          canton: c.canton,
          contractDate: new Date(c.contract_date),
          discoveryDate: new Date(c.discovery_date),
        }))
      );

      const timelineStateByCase = new Map<string, { status: "active" | "review"; prefillTriage: boolean }>(
        timeline.map((t) => [
          t.id,
          {
            status:
              t.status === "warning" || t.status === "urgent" || t.status === "expired" || t.status === "immediate-notice"
                ? "review"
                : "active",
            prefillTriage: t.status === "urgent" || t.status === "expired" || t.status === "immediate-notice",
          },
        ])
      );

      const docsByCase = protocols.reduce<Record<string, number>>((acc, p) => {
        if (!p.case_id) return acc;
        acc[p.case_id] = (acc[p.case_id] ?? 0) + 1;
        return acc;
      }, {});

      const timelineByCaseId = new Map(timeline.map((item) => [item.id, item]));

      const nextProjects: VaultProjectCard[] = dbCases.map((c) => {
        const archived = c.status === "archived";
        const timelineState = timelineStateByCase.get(c.id);
        const restoredStatus = timelineState?.status ?? "active";
        const restoredPrefillTriage = Boolean(timelineState?.prefillTriage);
        const timelineItem = timelineByCaseId.get(c.id);
        const timelineInput: ComplianceCaseInput = {
          id: c.id,
          projectName: c.project_name,
          canton: c.canton,
          contractDate: new Date(c.contract_date),
          discoveryDate: new Date(c.discovery_date),
        };
        const effectiveChecklist = normalizeFollowUpChecklistState({
          ...timelineItem?.checklistDefaults,
          ...(c.checklist ?? {}),
        });
        const progress = deriveChecklistProgress(effectiveChecklist);
        const auditMissingLabelKeys: TranslationKey[] = [
          ...(effectiveChecklist.defectDocumented ? [] : ["cases-checklist-defect-documented" as const]),
          ...(effectiveChecklist.evidenceAttached ? [] : ["cases-checklist-evidence-attached" as const]),
          ...(effectiveChecklist.noticeDrafted ? [] : ["cases-checklist-notice-drafted" as const]),
          ...(!timelineItem?.noticeApplies || effectiveChecklist.calendarReminderExported
            ? []
            : ["cases-checklist-calendar-exported" as const]),
          ...(docsByCase[c.id] > 0 ? [] : ["cases-linked-protocols" as const]),
        ];
        return {
          id: c.id,
          name: c.project_name,
          status: archived ? "archived" : restoredStatus,
          restoredStatus,
          restoredPrefillTriage,
          docs: docsByCase[c.id] ?? 0,
          compliance: Math.round((progress.completed / progress.total) * 100),
          checklistCompleted: progress.completed,
          checklistTotal: progress.total,
          auditMissingLabelKeys,
          legalStatus: timelineItem?.status ?? null,
          legalRegime: timelineItem?.regime ?? null,
          daysToDeadline: timelineItem?.daysToDeadline ?? null,
          timelineInput,
          updatedAt: new Date(c.updated_at ?? c.created_at).getTime(),
          sourceUpdatedAt: c.updated_at,
          archived,
          prefillTriage: !archived && restoredPrefillTriage,
        };
      });

      const isDifferentUserRefresh = lastSuccessfulUserIdRef.current !== user.id;
      hasLoadedProjectsRef.current = true;
      lastSuccessfulUserIdRef.current = user.id;
      if (isDifferentUserRefresh) {
        setStatusMutationFeedback(null);
      }
      setProjects(nextProjects);
      const refreshedProjectIds = new Set<string>(statusMutationRefreshProjectIdsRef.current);
      const resolvedProjectIds = new Set<string>();
      const confirmedAmbiguousProjectIds = new Set<string>();
      refreshedProjectIds.forEach((projectId) => {
        const expectedStatus = ambiguousStatusExpectedRef.current.get(projectId);
        const refreshedProject = nextProjects.find((project) => project.id === projectId);
        if (expectedStatus && refreshedProject?.status !== expectedStatus) {
          // A transport failure cannot prove that the database write failed: it
          // may still be blocked and commit later. Keep export/status actions
          // guarded and expose the existing retry control until a snapshot
          // actually observes the expected status.
          return;
        }
        if (expectedStatus && refreshedProject?.status === expectedStatus) {
          confirmedAmbiguousProjectIds.add(projectId);
        }

        ambiguousStatusExpectedRef.current.delete(projectId);
        pendingStatusMutationProjectIdsRef.current.delete(projectId);
        statusMutationRefreshProjectIdsRef.current.delete(projectId);
        resolvedProjectIds.add(projectId);
      });
      if (resolvedProjectIds.size > 0) {
        setStatusMutationProjectIds((current) =>
          current.filter((projectId) => !resolvedProjectIds.has(projectId))
        );
      }
      if (confirmedAmbiguousProjectIds.size > 0) {
        setStatusMutationErrors((current: Record<string, TranslationKey>) => {
          const next = { ...current };
          confirmedAmbiguousProjectIds.forEach((projectId) => delete next[projectId]);
          return next;
        });
      }
      const hasPendingMutationRefresh = statusMutationRefreshProjectIdsRef.current.size > 0;
      mutationRefreshPendingRef.current = hasPendingMutationRefresh;
      setMutationRefreshPending(hasPendingMutationRefresh);
      setLoading(false);
    } catch {
      if (fetchId !== latestFetchIdRef.current) return;
      handleRefreshFailure();
    }
  }, [user, api]);

  const triggerRefresh = useCallback(() => {
    const fetchId = ++latestFetchIdRef.current;
    if (!hasLoadedProjectsRef.current || lastSuccessfulUserIdRef.current !== user?.id) {
      setLoading(true);
    }
    setError(null);
    return runRefresh(fetchId);
  }, [runRefresh, user?.id]);

  const triggerMutationRefresh = useCallback(() => {
    mutationRefreshPendingRef.current = true;
    setMutationRefreshPending(true);
    return triggerRefresh();
  }, [triggerRefresh]);

  useEffect(() => {
    queueMicrotask(() => {
      triggerRefresh();
    });
  }, [triggerRefresh]);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  useEffect(() => {
    queryRef.current = query;
  }, [query]);

  const searchParamString = searchParams.toString();

  useEffect(() => {
    const params = new URLSearchParams(searchParamString);
    const nextActiveTab = parseVaultTab(params.get("tab"));
    const nextQuery = params.get("q") ?? "";
    const sanitizedParams = new URLSearchParams(params);
    const evidenceHandoff = evidenceUploadsEnabled
      ? parseVaultEvidenceHandoff(params.get("case"), params.get("evidence"))
      : null;
    const hasOwnedEvidenceParams = params.has("case") || params.has("evidence");

    if (authLoading && hasOwnedEvidenceParams) return;

    if (hasOwnedEvidenceParams) {
      sanitizedParams.delete("case");
      sanitizedParams.delete("evidence");
      if (
        evidenceHandoff
        && userId
        && (
          evidenceIntentUrlRef.current?.search !== searchParamString
          || evidenceIntentUrlRef.current.userId === null
        )
      ) {
        evidenceIntentUrlRef.current = { search: searchParamString, userId };
        setPendingEvidenceHandoff({ caseId: evidenceHandoff.caseId, userId });
        setEvidenceHandoff(null);
      } else if (!evidenceHandoff) {
        evidenceIntentUrlRef.current = null;
        evidenceHandoffCleanSearchRef.current = null;
        setPendingEvidenceHandoff(null);
        setEvidenceHandoff(null);
      }
    } else {
      evidenceIntentUrlRef.current = null;
      if (
        evidenceHandoffCleanSearchRef.current !== null
        && evidenceHandoffCleanSearchRef.current !== searchParamString
      ) {
        evidenceHandoffCleanSearchRef.current = null;
        setPendingEvidenceHandoff(null);
        setEvidenceHandoff(null);
      }
    }

    if (params.has("tab") && nextActiveTab === "projects") {
      sanitizedParams.delete("tab");
    }

    const sanitizedSearch = sanitizedParams.toString();
    if (evidenceHandoff && userId) {
      evidenceHandoffCleanSearchRef.current = sanitizedSearch;
    }
    if (sanitizedSearch !== searchParamString) {
      router.replace(sanitizedSearch ? `${pathname}?${sanitizedSearch}` : pathname, { scroll: false });
    }

    if (nextActiveTab === activeTabRef.current && nextQuery === queryRef.current) {
      return;
    }

    skipNextUrlWriteRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      setActiveTab(nextActiveTab);
      setQuery(nextQuery);
    });

    return () => window.cancelAnimationFrame(frame);
  }, [authLoading, pathname, router, searchParamString, userId]);

  useEffect(() => {
    const params = new URLSearchParams(searchParams.toString());
    if (authLoading && (params.has("case") || params.has("evidence"))) return;

    if (skipNextUrlWriteRef.current) {
      skipNextUrlWriteRef.current = false;
      return;
    }

    const normalizedQuery = query.trim();

    params.delete("case");
    params.delete("evidence");

    if (activeTab === "projects") params.delete("tab");
    else params.set("tab", activeTab);

    if (normalizedQuery) params.set("q", normalizedQuery);
    else params.delete("q");

    const next = params.toString();
    const current = searchParams.toString();

    if (next !== current) {
      router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false });
    }
  }, [activeTab, authLoading, pathname, query, router, searchParams]);

  useEffect(() => {
    if (
      !pendingEvidenceHandoff
      || !userId
      || pendingEvidenceHandoff.userId !== userId
      || lastSuccessfulUserIdRef.current !== userId
      || loading
      || error
    ) return;

    const exactProject = projects.find((project) => project.id === pendingEvidenceHandoff.caseId);
    setPendingEvidenceHandoff(null);
    if (!exactProject) {
      setEvidenceHandoff(null);
      return;
    }

    setEvidenceHandoff({ caseId: exactProject.id, userId, activate: true });
    setActiveTab(exactProject.archived ? "archived" : "projects");
  }, [error, loading, pendingEvidenceHandoff, projects, userId]);

  useEffect(() => {
    if (!evidenceHandoff?.activate) return;
    setEvidenceHandoff((current) => current ? { ...current, activate: false } : null);
  }, [evidenceHandoff?.activate]);

  const currentUserId = userId;
  const activeEvidenceHandoffCaseId =
    currentUserId
    && evidenceHandoff
    && evidenceHandoff.userId === currentUserId
    && lastSuccessfulUserIdRef.current === currentUserId
      ? evidenceHandoff.caseId
      : null;
  const activateEvidenceHandoffCaseId =
    evidenceHandoff?.activate
      ? activeEvidenceHandoffCaseId
      : null;

  const clearEvidenceHandoff = useCallback(() => {
    evidenceIntentUrlRef.current = null;
    evidenceHandoffCleanSearchRef.current = null;
    setPendingEvidenceHandoff(null);
    setEvidenceHandoff(null);
  }, []);

  const filteredProjects = useMemo(
    () => {
      if (activeEvidenceHandoffCaseId) {
        return projects.filter((project) => project.id === activeEvidenceHandoffCaseId);
      }

      return projects
        .filter((project) => (activeTab === "projects" ? !project.archived : project.archived))
        .filter((project) => {
          const q = query.trim().toLowerCase();
          if (!q) return true;
          return project.name.toLowerCase().includes(q) || t(statusLabelKey[project.status]).toLowerCase().includes(q);
        })
        .sort((a, b) => b.updatedAt - a.updatedAt);
    },
    [projects, activeTab, activeEvidenceHandoffCaseId, query, t]
  );

  const emptyState = useMemo(
    () =>
      getVaultEmptyState({
        activeTab,
        query,
        hasActiveProjects: projects.some((project) => !project.archived),
        hasArchivedProjects: projects.some((project) => project.archived),
      }),
    [activeTab, projects, query]
  );

  const emptyStateTitle = useMemo(
    () => interpolateTranslation(t(emptyState.titleKey), emptyState.titleParams),
    [emptyState.titleKey, emptyState.titleParams, t]
  );

  const emptyStateBody = useMemo(
    () => t(emptyState.bodyKey),
    [emptyState.bodyKey, t]
  );

  const emptyStateActionLabel = useMemo(
    () => (emptyState.actionLabelKey ? t(emptyState.actionLabelKey) : null),
    [emptyState.actionLabelKey, t]
  );

  const createProjectHref = buildVaultCreateProjectHref();

  const handleEmptyStateAction = useCallback((action: VaultEmptyStateAction) => {
    if (action === "clear-search") {
      clearEvidenceHandoff();
      setQuery("");
      return;
    }
    if (action === "show-projects") {
      clearEvidenceHandoff();
      setActiveTab("projects");
      return;
    }
    if (action === "show-archived") {
      clearEvidenceHandoff();
      setActiveTab("archived");
    }
  }, [clearEvidenceHandoff]);

  const navigateToCase = useCallback((href: string) => {
    router.push(href);
  }, [router]);

  const handleProjectArchiveToggle = useCallback(async (projectId: string, archived: boolean) => {
    if (!user || pendingStatusMutationProjectIdsRef.current.has(projectId)) return;

    const currentProject = projects.find((project) => project.id === projectId);
    if (!currentProject) return;

    const nextStatus = archived ? currentProject.restoredStatus : "archived";
    const previousProject = currentProject;
    const invalidatedMutationRefresh = mutationRefreshPendingRef.current;

    // A refresh started before this mutation may contain the old status. Invalidate
    // it before applying the optimistic state, then refresh from the committed row.
    latestFetchIdRef.current += 1;
    pendingStatusMutationProjectIdsRef.current.add(projectId);
    setStatusMutationProjectIds((current) => (current.includes(projectId) ? current : [...current, projectId]));
    setStatusMutationErrors((current) => {
      if (!(projectId in current)) return current;

      const next = { ...current };
      delete next[projectId];
      return next;
    });
    setStatusMutationFeedback((current) =>
      current?.projectId === projectId ? null : current
    );
    setProjects((current) =>
      current.map((project) =>
        project.id === projectId
          ? {
              ...project,
              archived: !archived,
              status: nextStatus,
              prefillTriage: archived ? project.restoredPrefillTriage : false,
              updatedAt: Date.now(),
            }
          : project
      )
    );

    try {
      const { error: updateError } = await api
        .from("cases")
        .update({
          status: nextStatus,
          updated_at: new Date().toISOString(),
        })
        .eq("id", projectId)
        .eq("user_id", user.id);

      if (updateError) {
        setProjects((current) =>
          current.map((project) =>
            project.id === projectId
              ? previousProject
              : project
          )
        );
        setStatusMutationErrors((current) => ({
          ...current,
          [projectId]: "vault-update-status-error",
        }));
        setStatusMutationFeedback((current) =>
          current?.projectId === projectId ? null : current
        );
        pendingStatusMutationProjectIdsRef.current.delete(projectId);
        ambiguousStatusExpectedRef.current.delete(projectId);
        statusMutationRefreshProjectIdsRef.current.delete(projectId);
        setStatusMutationProjectIds((current) =>
          current.filter((currentProjectId) => currentProjectId !== projectId)
        );
        if (invalidatedMutationRefresh && currentUserIdRef.current === user.id) {
          void triggerMutationRefresh();
        }
        return;
      }

      setStatusMutationErrors((current) => {
        if (!(projectId in current)) return current;

        const next = { ...current };
        delete next[projectId];
        return next;
      });
      if (currentUserIdRef.current === user.id) {
        setStatusMutationFeedback({
          projectId,
          projectName: currentProject.name,
          key: archived ? "vault-restore-success" : "vault-archive-success",
        });
        statusMutationRefreshProjectIdsRef.current.add(projectId);
        void triggerMutationRefresh();
      }
    } catch {
      setProjects((current) =>
        current.map((project) =>
          project.id === projectId
            ? previousProject
            : project
        )
      );
      setStatusMutationErrors((current) => ({
        ...current,
        [projectId]: "vault-update-status-error",
      }));
      setStatusMutationFeedback((current) =>
        current?.projectId === projectId ? null : current
      );
      if (currentUserIdRef.current === user.id) {
        // The write may have committed even when its response was lost. Keep the
        // optimistic-export guard until a later snapshot observes the expected
        // status. An old snapshot is not conclusive while the rejected write may
        // still be waiting on a database lock.
        ambiguousStatusExpectedRef.current.set(projectId, nextStatus);
        statusMutationRefreshProjectIdsRef.current.add(projectId);
        void triggerMutationRefresh();
      } else {
        pendingStatusMutationProjectIdsRef.current.delete(projectId);
        setStatusMutationProjectIds((current) =>
          current.filter((currentProjectId) => currentProjectId !== projectId)
        );
      }
    }
  }, [projects, api, triggerMutationRefresh, user]);

  const handleAuditExport = useCallback(async () => {
    const ownerId = user?.id;
    if (
      !ownerId
      || projects.length === 0
      || lastSuccessfulUserIdRef.current !== ownerId
      || pendingStatusMutationProjectIdsRef.current.size > 0
      || mutationRefreshPendingRef.current
      || auditExportInFlightRef.current
    ) {
      return;
    }

    auditExportInFlightRef.current = true;
    const requestId = ++auditExportRequestIdRef.current;
    setAuditExportPending(true);
    setAuditExportFeedback(null);
    if (auditExportFeedbackTimerRef.current) {
      window.clearTimeout(auditExportFeedbackTimerRef.current);
      auditExportFeedbackTimerRef.current = null;
    }

    const isCurrent = () =>
      mountedRef.current
      && auditExportRequestIdRef.current === requestId
      && currentUserIdRef.current === ownerId
      && lastSuccessfulUserIdRef.current === ownerId;

    const showFeedback = (key: TranslationKey) => {
      if (!isCurrent()) return;
      setAuditExportFeedback(key);
      auditExportFeedbackTimerRef.current = window.setTimeout(() => {
        if (!isCurrent()) return;
        setAuditExportFeedback(null);
        auditExportFeedbackTimerRef.current = null;
      }, 2000);
    };

    try {
      // Yield once so the synchronous in-flight guard also covers rapid repeated activation.
      await Promise.resolve();
      if (!isCurrent()) return;

      const generatedAt = new Date();
      const labels: VaultAuditCsvLabels = {
        generatedAt: t("vault-audit-export-generated-at"),
        scope: t("vault-audit-export-scope"),
        scopeValue: t("vault-audit-export-scope-value"),
        caseId: t("vault-audit-export-case-id"),
        project: t("vault-audit-export-project"),
        lifecycleStatus: t("vault-audit-export-lifecycle"),
        legalStatus: t("vault-audit-export-legal-status"),
        legalRegime: t("vault-audit-export-legal-regime"),
        deadlineContext: t("vault-audit-export-deadline"),
        checklistCompleted: t("vault-audit-export-checklist-completed"),
        checklistTotal: t("vault-audit-export-checklist-total"),
        missingAuditItems: t("vault-audit-export-missing"),
        linkedProtocols: t("vault-audit-export-linked-protocols"),
        sourceUpdatedAt: t("vault-audit-export-source-updated"),
        noMissingItems: t("vault-audit-export-none"),
        unavailable: t("vault-audit-export-unavailable"),
      };
      const currentTimelineByCaseId = new Map(
        buildComplianceCaseTimeline(projects.map((project) => project.timelineInput))
          .map((item) => [item.id, item])
      );
      const rows = projects.map((project) => {
        const currentTimeline = currentTimelineByCaseId.get(project.id);
        const currentLifecycleStatus: VaultProjectCard["status"] = project.archived
          ? "archived"
          : currentTimeline?.status === "warning"
            || currentTimeline?.status === "urgent"
            || currentTimeline?.status === "expired"
            || currentTimeline?.status === "immediate-notice"
            ? "review"
            : "active";
        return {
          caseId: project.id,
          project: project.name,
          lifecycleStatus: t(statusLabelKey[currentLifecycleStatus]),
          legalStatus: currentTimeline ? t(legalStatusLabelKey[currentTimeline.status]) : null,
          legalRegime: currentTimeline?.regime
            ? t(currentTimeline.regime === "old" ? "vault-audit-export-regime-old" : "vault-audit-export-regime-new")
            : null,
          deadlineContext: currentTimeline
            ? getLocalizedCountdownLabel(
                { legalRegime: currentTimeline.regime, daysToDeadline: currentTimeline.daysToDeadline },
                t
              )
            : null,
          checklistCompleted: project.checklistCompleted,
          checklistTotal: project.checklistTotal,
          missingAuditItems: project.auditMissingLabelKeys.map((key) => t(key)),
          linkedProtocols: project.docs,
          sourceUpdatedAt: project.sourceUpdatedAt,
        };
      });
      const csv = buildVaultAuditCsv(rows, labels, generatedAt);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      try {
        if (!isCurrent()) return;
        anchor.href = url;
        anchor.download = vaultAuditCsvFilename(generatedAt);
        anchor.click();
      } finally {
        anchor.remove();
        URL.revokeObjectURL(url);
      }
      showFeedback("vault-audit-export-success");
    } catch {
      showFeedback("vault-audit-export-error");
    } finally {
      if (auditExportRequestIdRef.current === requestId) {
        auditExportInFlightRef.current = false;
        if (mountedRef.current && currentUserIdRef.current === ownerId) {
          setAuditExportPending(false);
        }
      }
    }
  }, [projects, t, user?.id]);

  return (
    <div className="max-w-6xl mx-auto h-[calc(100vh-100px)] flex flex-col">
      <header className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-3xl font-bold mb-2">{t("vault-title")}</h1>
          <p className="text-slate-400">{t("vault-subtitle")}</p>
        </div>
        <div className="flex w-full flex-col items-stretch gap-3 sm:w-auto sm:flex-row sm:items-start">
          {!loading && !error && projects.length > 0 && user && lastSuccessfulUserIdRef.current === user.id ? (
            <div className="max-w-sm text-left sm:text-right">
              <button
                type="button"
                onClick={() => void handleAuditExport()}
                disabled={auditExportPending || mutationRefreshPending || statusMutationProjectIds.length > 0}
                className="inline-flex items-center gap-2 rounded-lg border border-accent/30 bg-accent/10 px-4 py-2 text-sm font-bold text-accent transition hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-60 sm:ml-auto"
              >
                {auditExportPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                {t(auditExportPending ? "vault-audit-export-preparing" : "vault-audit-export-action")}
              </button>
              <p className="mt-1 text-xs text-slate-500">{t("vault-audit-export-guidance")}</p>
              {auditExportFeedback ? (
                <p
                  role="status"
                  className={`mt-1 text-xs ${auditExportFeedback === "vault-audit-export-success" ? "text-emerald-300" : "text-red-300"}`}
                >
                  {t(auditExportFeedback)}
                </p>
              ) : null}
            </div>
          ) : null}
          <Link
            href={createProjectHref}
            className="flex items-center justify-center gap-2 self-start whitespace-nowrap rounded-lg border border-white/5 bg-white/10 px-4 py-2 text-sm font-bold text-white transition hover:bg-white/20"
          >
            <Plus className="w-4 h-4" /> {t("vault-new-project")}
          </Link>
        </div>
      </header>

      <div className="flex-1 glass-card rounded-3xl overflow-hidden flex flex-col border border-white/10">
        <div className="p-4 border-b border-white/5 flex items-center justify-between bg-white/[0.02]">
          <div role="tablist" aria-label={t("vault-title")} className="flex items-center gap-1 bg-black/20 p-1 rounded-lg">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "projects"}
              onClick={() => {
                clearEvidenceHandoff();
                setActiveTab("projects");
              }}
              className={`px-4 py-1.5 rounded-md text-sm font-medium transition ${activeTab === "projects" ? "bg-accent text-white shadow-lg" : "text-slate-400 hover:text-white"}`}
            >
              {t("vault-tab-projects")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "archived"}
              onClick={() => {
                clearEvidenceHandoff();
                setActiveTab("archived");
              }}
              className={`px-4 py-1.5 rounded-md text-sm font-medium transition ${activeTab === "archived" ? "bg-accent text-white shadow-lg" : "text-slate-400 hover:text-white"}`}
            >
              {t("vault-tab-archived")}
            </button>
          </div>
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              aria-label={t("vault-search-placeholder")}
              placeholder={t("vault-search-placeholder")}
              className="bg-black/20 border border-white/5 rounded-lg pl-10 pr-4 py-2 text-sm focus:outline-none focus:border-accent/50 w-64 transition"
              value={query}
              onChange={(e) => {
                clearEvidenceHandoff();
                setQuery(e.target.value);
              }}
            />
          </div>
        </div>

        {statusMutationFeedback && (
          <div role="status" className="border-b border-emerald-500/20 bg-emerald-500/[0.08] px-5 py-3 text-sm text-emerald-100">
            {interpolateTranslation(t(statusMutationFeedback.key), {
              projectName: statusMutationFeedback.projectName,
            })}
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-6">
          {loading ? (
            <div className="h-full flex items-center justify-center text-slate-400">
              <Loader2 className="w-5 h-5 animate-spin mr-2" /> {t("vault-loading")}
            </div>
          ) : error ? (
            <div
              role="alert"
              className="h-full rounded-2xl border border-red-500/30 bg-red-500/[0.06] px-5 py-4 text-red-100"
            >
              <div className="flex h-full flex-col items-center justify-center gap-4 text-center">
                <div className="flex items-center justify-center gap-2 text-red-300">
                  <AlertCircle className="w-5 h-5" />
                  <span>{t(error)}</span>
                </div>
                <button
                  type="button"
                  onClick={triggerRefresh}
                  className="rounded-lg border border-red-200/30 px-4 py-2 text-sm font-medium text-red-50 transition hover:bg-red-500/[0.12]"
                >
                  {t("vault-load-retry")}
                </button>
              </div>
            </div>
          ) : filteredProjects.length === 0 ? (
            <div className="h-full flex items-center justify-center">
              <div className="max-w-md w-full border border-white/10 rounded-2xl p-8 text-center text-slate-300 bg-white/[0.02]">
                <div className="w-12 h-12 rounded-full bg-white/5 flex items-center justify-center mx-auto mb-4 text-slate-400">
                  <Folder className="w-6 h-6" />
                </div>
                <h2 className="text-lg font-semibold text-white mb-2">{emptyStateTitle}</h2>
                <p className="text-sm text-slate-400 mb-5">{emptyStateBody}</p>
                {emptyStateActionLabel && emptyState.action === "create-project" && (
                  <Link
                    href={createProjectHref}
                    className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-sm font-medium text-white transition hover:bg-white/10"
                  >
                    {emptyStateActionLabel}
                  </Link>
                )}
                {emptyStateActionLabel && emptyState.action && emptyState.action !== "create-project" && (
                  <button
                    type="button"
                    onClick={() => handleEmptyStateAction(emptyState.action)}
                    className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-sm font-medium text-white transition hover:bg-white/10"
                  >
                    {emptyStateActionLabel}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {filteredProjects.map((project, i) => {
                const caseHandoffHref = buildCaseHandoffHref(project.id);
                const isStatusMutationPending = statusMutationProjectIds.includes(project.id);

                return (
                  <motion.div
                    key={project.id}
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: i * 0.06 }}
                    className="bg-white/5 hover:bg-white/10 border border-white/5 hover:border-accent/30 rounded-2xl transition group relative overflow-hidden"
                  >
                    {isStatusMutationPending ? (
                      <span
                        data-testid={`vault-project-card-${project.id}`}
                        aria-label={`${project.name} ${t("vault-open-in-cases")}`}
                        aria-disabled="true"
                        className="absolute inset-0 rounded-2xl cursor-not-allowed"
                      >
                        <span className="sr-only">{project.name} {t("vault-open-in-cases")}</span>
                      </span>
                    ) : (
                      <Link
                        href={caseHandoffHref}
                        data-testid={`vault-project-card-${project.id}`}
                        aria-label={`${project.name} ${t("vault-open-in-cases")}`}
                        onClick={(event) => {
                          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                            return;
                          }

                          event.preventDefault();
                          navigateToCase(caseHandoffHref);
                        }}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter" && event.key !== " ") {
                            return;
                          }

                          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                            return;
                          }

                          event.preventDefault();
                          navigateToCase(caseHandoffHref);
                        }}
                        className="absolute inset-0 rounded-2xl focus:outline-none focus:ring-2 focus:ring-accent/60 focus:ring-inset"
                      >
                        <span className="sr-only">{project.name} {t("vault-open-in-cases")}</span>
                      </Link>
                    )}

                    <div className="absolute top-0 left-0 w-1 h-full bg-gradient-to-b from-accent to-transparent opacity-0 group-hover:opacity-100 transition duration-500" />

                    <article className="relative z-10 p-6 pointer-events-none">
                      <div className="flex justify-between items-start mb-6">
                        <div className="p-3 bg-blue-500/10 rounded-xl text-blue-400 group-hover:bg-accent/10 group-hover:text-accent transition-colors">
                          <Folder className="w-6 h-6" />
                        </div>
                      </div>

                      <h3 className="text-lg font-bold mb-1 group-hover:text-accent transition-colors">{project.name}</h3>
                      <p className="text-xs text-slate-500 mb-6">
                        {interpolateTranslation(t("vault-last-updated"), { relative: formatRelativeUpdate(project.updatedAt, lang) })}
                      </p>

                      <div className="flex items-center justify-between text-sm mb-3">
                        <div className="flex items-center gap-2 text-slate-300">
                          <FileText className="w-4 h-4 text-slate-500" />
                          <span>{project.docs} {t("vault-linked-protocols-label")}</span>
                        </div>
                        <span className={`text-xs px-2 py-1 rounded-md ${statusClass[project.status]}`}>
                          {t(statusLabelKey[project.status])}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 text-emerald-400 bg-emerald-400/10 px-2 py-1 rounded-md w-fit">
                        <ShieldCheck className="w-3 h-3" />
                        <span className="font-bold">{project.compliance}%</span>
                        <span className="text-xs text-emerald-200/90">
                          {interpolateTranslation(t("vault-checklist-progress"), {
                            completed: String(project.checklistCompleted),
                            total: String(project.checklistTotal),
                          })}
                        </span>
                      </div>

                      {project.legalStatus ? (
                        <div className="mt-3 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-sm text-slate-200">
                          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs uppercase tracking-[0.08em] text-slate-500">
                            <span>{t("vault-audit-snapshot-label")}</span>
                            <span className="rounded-md border border-blue-400/20 bg-blue-400/10 px-2 py-0.5 normal-case tracking-normal text-blue-200">
                              {t(legalStatusLabelKey[project.legalStatus])}
                            </span>
                          </div>
                          <p className="font-medium text-white">
                            {t(legalNextActionKey[project.legalStatus])}
                          </p>
                          <p className="mt-1 text-xs text-slate-400">
                            {interpolateTranslation(t("vault-audit-deadline-context"), {
                              context: getLocalizedCountdownLabel(project, t),
                            })}
                          </p>
                          <p className="mt-2 text-xs text-slate-300">
                            {project.auditMissingLabelKeys.length === 0
                              ? t("cases-audit-complete")
                              : `${t("cases-audit-missing")}: ${project.auditMissingLabelKeys.map((key) => t(key)).join(", ")}`}
                          </p>
                        </div>
                      ) : null}

                      <div className="mt-6 space-y-3">
                        <div className="flex flex-wrap items-center gap-3">
                          <span className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm font-medium text-white transition group-hover:border-accent/40 group-hover:bg-accent/10 group-hover:text-accent">
                            {t("vault-open-in-cases")}
                          </span>
                          <button
                            type="button"
                            disabled={isStatusMutationPending}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleProjectArchiveToggle(project.id, project.archived);
                            }}
                            className="pointer-events-auto inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm font-medium text-white transition hover:border-white/20 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {t(project.archived ? "vault-restore-project" : "vault-archive-project")}
                          </button>
                        </div>
                        {statusMutationErrors[project.id] ? (
                          <div role="alert" className="pointer-events-auto space-y-2 text-sm text-red-300">
                            <p>{t(statusMutationErrors[project.id])}</p>
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                void triggerMutationRefresh();
                              }}
                              className="rounded border border-red-300/30 px-3 py-1.5 text-xs text-red-100 transition hover:bg-red-500/10"
                            >
                              {t("vault-load-retry")}
                            </button>
                          </div>
                        ) : null}
                        {user && evidenceUploadsEnabled ? (
                          <CaseEvidencePanel
                            userId={user.id}
                            caseId={project.id}
                            caseName={project.name}
                            readOnly={project.archived}
                            activateOnce={project.id === activateEvidenceHandoffCaseId}
                            onChecklistUpdated={triggerMutationRefresh}
                          />
                        ) : null}
                      </div>
                    </article>
                  </motion.div>
                );
              })}

              <Link
                href={createProjectHref}
                className="border-2 border-dashed border-white/10 rounded-2xl flex flex-col items-center justify-center p-6 text-slate-500 hover:text-white hover:border-white/20 hover:bg-white/5 cursor-pointer transition min-h-[200px]"
              >
                <div className="w-12 h-12 rounded-full bg-white/5 flex items-center justify-center mb-4">
                  <Plus className="w-6 h-6" />
                </div>
                <span className="font-medium text-sm">{t("vault-create-project")}</span>
              </Link>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
