import axios, { AxiosInstance, AxiosResponse } from "axios";
import { User, ProfileUpdate } from "../store/slices/authSlice";
import { Project, Task } from "../store/slices/projectsSlice";
import { TimeEntry } from "../store/slices/timeEntriesSlice";
import { Favorite } from "../store/slices/favoritesSlice";
import { ApiKey } from "../store/slices/apiKeysSlice";
import type {
  AuditEvent,
  BillingStatus,
  Invoice,
  InvoiceSettings,
  InvoiceStatus,
  InvoiceSummary,
  PublicTimesheetView,
  ShareLink,
  Timer,
  TimerNote,
  Timesheet,
} from "../types/agent";

export interface TimesheetParams {
  startDate?: string;
  endDate?: string;
  projectId?: string;
  timezone?: string;
}

const query = (params: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
};

// In production the UI is served by nginx which reverse-proxies /api/ to the
// API container, so no absolute URL is needed. VITE_API_URL is only required
// for local dev where the UI and API run on different ports.
const API_BASE_URL =
  (import.meta as any).env.VITE_API_URL || "/api";

// Rate limit tracking — shared across all requests
let rateLimitedUntil = 0;

// Maximum client-side backoff to prevent extended lockouts from large Retry-After values
const MAX_BACKOFF_MS = 60_000; // 60 seconds

// Endpoints exempt from client-side rate limit blocking (must remain functional)
const RATE_LIMIT_EXEMPT_PATHS = ["/auth/login", "/auth/register", "/auth/me", "/health"];

/** Check if the client is currently backing off from a 429 */
function isRateLimited(): boolean {
  return Date.now() < rateLimitedUntil;
}

class APIClient {
  private client: AxiosInstance;

  constructor() {
    this.client = axios.create({
      baseURL: API_BASE_URL,
      headers: {
        "Content-Type": "application/json",
      },
    });

    // Request interceptor to add auth token and block when rate-limited
    this.client.interceptors.request.use(
      (config) => {
        // Block non-critical requests while rate-limited to avoid wasting quota
        if (isRateLimited()) {
          const url = config.url || "";
          const isExempt = RATE_LIMIT_EXEMPT_PATHS.some((path) => url.includes(path));
          if (!isExempt) {
            const waitSec = Math.ceil((rateLimitedUntil - Date.now()) / 1000);
            return Promise.reject(
              new Error(`Rate limited — retry in ${waitSec}s`)
            );
          }
        }

        const token = localStorage.getItem("token");
        if (token) {
          config.headers.Authorization = `Bearer ${token}`;
        }
        return config;
      },
      (error) => {
        return Promise.reject(error);
      }
    );

    // Response interceptor for error handling
    this.client.interceptors.response.use(
      (response) => response,
      (error) => {
        // Handle rate limiting (429). Only the rate limiter's 429 (it sends
        // Retry-After and a retryAfter field) means "back off"; other 429s,
        // like the running-timer cap, are ordinary errors with a message.
        const isRateLimit =
          error.response?.status === 429 &&
          (error.response.headers?.["retry-after"] != null || error.response.data?.retryAfter != null);
        if (isRateLimit) {
          const retryAfter = error.response.headers?.["retry-after"];
          // Use Retry-After header if present, otherwise default to 60s
          const parsed = retryAfter ? Number(retryAfter) : NaN;
          const waitMs = Math.min(
            !isNaN(parsed) ? parsed * 1000 : MAX_BACKOFF_MS,
            MAX_BACKOFF_MS
          );
          rateLimitedUntil = Date.now() + waitMs;
          console.warn(
            `[API] Rate limited. Backing off for ${Math.ceil(waitMs / 1000)}s`
          );
          return Promise.reject(error);
        }

        if (error.response?.status === 401) {
          // Signed out by the server (expired session, deleted account):
          // forget the profile too, as signing out does.
          try {
            localStorage.removeItem("token");
            localStorage.removeItem("user");
          } catch {
            // Storage unavailable: nothing was kept.
          }
          window.location.href = "/login";
        }
        return Promise.reject(error);
      }
    );
  }

  // Generic request method
  private async request<T>(
    method: string,
    url: string,
    data?: any
  ): Promise<T> {
    const response: AxiosResponse<T> = await this.client.request({
      method,
      url,
      data,
    });
    return response.data;
  }

  /** Raw text responses (Markdown/CSV exports). */
  private async requestText(url: string): Promise<string> {
    const response = await this.client.request<string>({ method: "GET", url, responseType: "text" });
    return response.data;
  }

  // Auth API
  auth = {
    getCaptcha: async () => {
      return this.request<{ captchaId: string; captchaSvg: string }>(
        "GET",
        "/auth/captcha"
      );
    },

    login: async (credentials: { email: string; password: string }) => {
      return this.request<{ user: User; token: string }>(
        "POST",
        "/auth/login",
        credentials
      );
    },

    register: async (userData: {
      email: string;
      password: string;
      name: string;
      captchaId: string;
      captchaValue: string;
    }) => {
      return this.request<{ user: User; token: string }>(
        "POST",
        "/auth/register",
        userData
      );
    },

    getCurrentUser: async () => {
      const response = await this.request<{ user: User }>("GET", "/auth/me");
      return response.user;
    },

    requestPasswordReset: async (email: string) => {
      return this.request<{ message: string }>(
        "POST",
        "/auth/request-password-reset",
        { email }
      );
    },

    resetPassword: async (token: string, password: string) => {
      return this.request<{ message: string; user: User; token: string }>(
        "POST",
        "/auth/reset-password",
        { token, password }
      );
    },

    /** Deletes the account and all of its data (cancels any subscription). */
    deleteAccount: async (password: string) => {
      return this.request<{ deleted: true }>("DELETE", "/users/me", { password });
    },

    updateProfile: async (profileData: ProfileUpdate) => {
      const response = await this.request<{ message: string; user: User }>(
        "PUT",
        "/users/profile",
        profileData
      );
      return response.user;
    },

    getDashboardEarnings: async () => {
      // Use shared timezone utility
      const userTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const queryParams = new URLSearchParams();
      queryParams.append("timezone", userTimezone);

      return this.request<{
        earnings: {
          currentTimer: {
            earnings: number;
            duration: number;
            isRunning: boolean;
            hourlyRate: number;
          };
          today: {
            earnings: number;
            duration: number;
          };
          thisWeek: {
            earnings: number;
            duration: number;
          };
        };
      }>("GET", `/users/dashboard-earnings?${queryParams.toString()}`);
    },

    logout: async () => {
      return this.request<void>("POST", "/auth/logout");
    },
  };

  // Projects API
  projects = {
    getProjects: async () => {
      const response = await this.request<{ projects: Project[] }>(
        "GET",
        "/projects"
      );
      return response.projects;
    },

    getProject: async (id: string) => {
      const response = await this.request<{ project: Project }>(
        "GET",
        `/projects/${id}`
      );
      return response.project;
    },

    createProject: async (projectData: {
      name: string;
      description?: string;
      color?: string;
      hourlyRate?: number;
    }) => {
      const response = await this.request<{
        message: string;
        project: Project;
      }>("POST", "/projects", projectData);
      return response.project;
    },

    updateProject: async (id: string, projectData: Partial<Project>) => {
      const response = await this.request<{
        message: string;
        project: Project;
      }>("PUT", `/projects/${id}`, projectData);
      return response.project;
    },

    deleteProject: async (id: string) => {
      return this.request<void>("DELETE", `/projects/${id}`);
    },
  };

  // Tasks API (updated to match your API structure)
  tasks = {
    getTasks: async (projectId?: string, isCompleted?: boolean) => {
      const params = new URLSearchParams();
      if (projectId) params.append("projectId", projectId);
      if (isCompleted !== undefined)
        params.append("isCompleted", isCompleted.toString());

      const queryString = params.toString();
      const url = `/tasks${queryString ? `?${queryString}` : ""}`;
      const response = await this.request<{ tasks: Task[] }>("GET", url);
      return response.tasks;
    },

    getTask: async (id: string) => {
      const response = await this.request<{ task: Task }>(
        "GET",
        `/tasks/${id}`
      );
      return response.task;
    },

    createTask: async (taskData: {
      name: string;
      description?: string;
      projectId: string;
      hourlyRate?: number;
    }) => {
      const response = await this.request<{
        message: string;
        task: Task;
      }>("POST", "/tasks", taskData);
      return response.task;
    },

    updateTask: async (id: string, taskData: Partial<Task>) => {
      const response = await this.request<{
        message: string;
        task: Task;
      }>("PUT", `/tasks/${id}`, taskData);
      return response.task;
    },

    deleteTask: async (id: string) => {
      return this.request<{ message: string }>("DELETE", `/tasks/${id}`);
    },
  };

  // Time Entries API
  timeEntries = {
    getTimeEntries: async (
      params: {
        startDate?: string;
        endDate?: string;
        projectId?: string;
        page?: number;
        limit?: number;
      } = {}
    ) => {
      const queryParams = new URLSearchParams();
      if (params.startDate) queryParams.append("startDate", params.startDate);
      if (params.endDate) queryParams.append("endDate", params.endDate);
      if (params.projectId) queryParams.append("projectId", params.projectId);
      if (params.page) queryParams.append("page", params.page.toString());
      if (params.limit) queryParams.append("limit", params.limit.toString());

      const url = `/time-entries${
        queryParams.toString() ? `?${queryParams.toString()}` : ""
      }`;
      return this.request<{
        entries: TimeEntry[];
        pagination: {
          page: number;
          limit: number;
          total: number;
          pages: number;
        };
      }>("GET", url);
    },

    getTimeEntry: async (id: string) => {
      return this.request<TimeEntry>("GET", `/time-entries/${id}`);
    },

    getCurrentEntry: async () => {
      return this.request<TimeEntry | null>("GET", "/time-entries/current");
    },

    getRunningEntries: async () => {
      const response = await this.request<{ timeEntries: TimeEntry[] }>(
        "GET",
        "/time-entries/running"
      );
      return response.timeEntries;
    },

    createTimeEntry: async (entryData: {
      description?: string;
      startTime: string;
      endTime: string;
      projectId?: string;
      taskId?: string;
    }) => {
      // The API answers { message, timeEntry }.
      const response = await this.request<{ timeEntry: TimeEntry }>("POST", "/time-entries", entryData);
      return response.timeEntry;
    },

    updateTimeEntry: async (
      id: string,
      entryData: {
        description?: string | null;
        startTime?: string;
        endTime?: string;
        hours?: number;
        projectId?: string | null;
        taskId?: string | null;
      }
    ) => {
      const response = await this.request<{ timeEntry: TimeEntry }>("PUT", `/time-entries/${id}`, entryData);
      return response.timeEntry;
    },

    deleteTimeEntry: async (id: string) => {
      return this.request<void>("DELETE", `/time-entries/${id}`);
    },

    startTimer: async (data: {
      projectId?: string;
      taskId?: string;
      description?: string;
    }) => {
      const response = await this.request<{
        message: string;
        timeEntry: TimeEntry;
      }>("POST", "/time-entries/start", data);
      return response.timeEntry;
    },

    stopTimer: async (id: string) => {
      const response = await this.request<{
        message: string;
        timeEntry: TimeEntry;
      }>("POST", `/time-entries/${id}/stop`);
      return response.timeEntry;
    },
  };

  // Reports API
  reports = {
    getSummaryReport: async (params: {
      startDate: string;
      endDate: string;
      projectId?: string;
      timezone?: string;
    }) => {
      const queryParams = new URLSearchParams();
      queryParams.append("startDate", params.startDate);
      queryParams.append("endDate", params.endDate);
      if (params.projectId) queryParams.append("projectId", params.projectId);
      if (params.timezone) queryParams.append("timezone", params.timezone);

      const url = `/reports/summary?${queryParams.toString()}`;
      return this.request<{
        summary: {
          totalDuration: number;
          totalEarnings: number;
          entryCount: number;
          averageSessionDuration: number;
          projectBreakdown: Array<{
            projectId: string;
            projectName: string;
            color: string;
            totalDuration: number;
            totalEarnings: number;
            entryCount: number;
          }>;
          dailyBreakdown: Array<{
            date: string;
            totalDuration: number;
            totalEarnings: number;
            entryCount: number;
          }>;
        };
      }>("GET", url);
    },

    getDetailedReport: async (params: {
      startDate: string;
      endDate: string;
      projectId?: string;
      taskId?: string;
      timezone?: string;
    }) => {
      const queryParams = new URLSearchParams();
      queryParams.append("startDate", params.startDate);
      queryParams.append("endDate", params.endDate);
      if (params.projectId) queryParams.append("projectId", params.projectId);
      if (params.taskId) queryParams.append("taskId", params.taskId);
      if (params.timezone) queryParams.append("timezone", params.timezone);

      const url = `/reports/detailed?${queryParams.toString()}`;
      return this.request<{
        timeEntries: Array<{
          id: string;
          description: string | null;
          startTime: string;
          endTime: string;
          duration: number;
          hourlyRateSnapshot: number | null;
          earnings: number;
          project: {
            id: string;
            name: string;
            color: string;
          } | null;
          task: {
            id: string;
            name: string;
          } | null;
        }>;
        totalEntries: number;
      }>("GET", url);
    },
  };

  // Favorites API
  favorites = {
    getFavorites: async () => {
      const response = await this.request<{ favorites: Favorite[] }>(
        "GET",
        "/favorites"
      );
      return response.favorites;
    },

    createFavorite: async (data: {
      projectId: string;
      taskId?: string;
      description?: string;
    }) => {
      const response = await this.request<{
        message: string;
        favorite: Favorite;
      }>("POST", "/favorites", data);
      return response.favorite;
    },

    deleteFavorite: async (id: string) => {
      return this.request<{ message: string }>("DELETE", `/favorites/${id}`);
    },

  };

  // API Keys (programmatic access tokens)
  apiKeys = {
    list: async () => {
      const response = await this.request<{ apiKeys: ApiKey[] }>(
        "GET",
        "/api-keys"
      );
      return response.apiKeys;
    },

    create: async (data: { name: string; expiresAt?: string; aiByDefault?: boolean }) => {
      return this.request<{
        message: string;
        apiKey: ApiKey;
        token: string;
      }>("POST", "/api-keys", data);
    },

    revoke: async (id: string) => {
      return this.request<{ message: string }>("DELETE", `/api-keys/${id}`);
    },
  };

  // Health check
  timers = {
    list: async (status: "active" | "running" | "paused" | "stopped" | "all" = "active", limit = 50) =>
      (await this.request<{ timers: Timer[] }>("GET", `/timers${query({ status, limit })}`)).timers,
    get: async (id: string) =>
      (await this.request<{ timer: Timer & { segments: unknown[]; notes: TimerNote[] } }>("GET", `/timers/${id}`)).timer,
    pause: async (id: string) => this.request<{ timer: Timer }>("POST", `/timers/${id}/pause`, {}),
    resume: async (id: string) => this.request<{ timer: Timer }>("POST", `/timers/${id}/resume`, {}),
    stop: async (id: string) => this.request<{ timer: Timer }>("POST", `/timers/${id}/stop`, {}),
    update: async (id: string, data: { description?: string | null; projectId?: string | null; taskId?: string | null }) =>
      this.request<{ timer: Timer; learnedRepoPattern?: string | null }>("PATCH", `/timers/${id}`, data),
    addNote: async (id: string, body: string) =>
      (await this.request<{ note: TimerNote }>("POST", `/timers/${id}/notes`, { body })).note,
    history: async (id: string) =>
      (await this.request<{ events: AuditEvent[] }>("GET", `/timers/${id}/history`)).events,
  };

  entryHistory = async (id: string) =>
    (await this.request<{ events: AuditEvent[] }>("GET", `/time-entries/${id}/history`)).events;

  timesheets = {
    get: async (params: TimesheetParams) =>
      (await this.request<{ timesheet: Timesheet }>("GET", `/reports/timesheet${query({ ...params })}`)).timesheet,
    markdown: async (params: TimesheetParams) =>
      this.requestText(`/reports/timesheet${query({ ...params, format: "markdown" })}`),
    csv: async (params: TimesheetParams) => this.requestText(`/reports/timesheet${query({ ...params, format: "csv" })}`),
  };

  invoices = {
    list: async (projectId?: string) =>
      (await this.request<{ invoices: InvoiceSummary[] }>("GET", `/invoices${query({ projectId })}`)).invoices,
    get: async (id: string) => (await this.request<{ invoice: Invoice }>("GET", `/invoices/${encodeURIComponent(id)}`)).invoice,
    create: async (data: {
      projectId: string;
      startDate: string;
      endDate: string;
      timezone?: string;
      dueDays?: number | null;
      number?: string | null;
      memo?: string | null;
      allowOverlap?: boolean;
      continue?: boolean;
      allowUnrated?: boolean;
    }) => (await this.request<{ invoice: Invoice }>("POST", "/invoices", data)).invoice,
    update: async (id: string, data: { status?: InvoiceStatus; memo?: string | null; allowOverlap?: boolean }) =>
      (await this.request<{ invoice: Invoice }>("PATCH", `/invoices/${encodeURIComponent(id)}`, data)).invoice,
    remove: async (id: string) => this.request<void>("DELETE", `/invoices/${encodeURIComponent(id)}`),
    settings: async () => this.request<InvoiceSettings>("GET", "/invoices/settings"),
    saveSettings: async (data: { invoiceDetails: string | null }) => this.request<InvoiceSettings>("PUT", "/invoices/settings", data),
  };

  shareLinks = {
    list: async () => (await this.request<{ shareLinks: ShareLink[] }>("GET", "/share-links")).shareLinks,
    create: async (data: {
      name?: string;
      projectId?: string;
      startDate?: string;
      endDate?: string;
      rollingDays?: number;
      timezone?: string;
      showAmounts?: boolean;
      showNotes?: boolean;
      expiresAt?: string;
    }) => this.request<{ shareLink: ShareLink; token: string; url: string }>("POST", "/share-links", data),
    revoke: async (id: string) => this.request<{ revoked: boolean }>("DELETE", `/share-links/${id}`),
  };

  publicTimesheets = {
    get: async (token: string) =>
      this.request<PublicTimesheetView>("GET", `/public/timesheets/${encodeURIComponent(token)}`),
    markdown: async (token: string) =>
      this.requestText(`/public/timesheets/${encodeURIComponent(token)}?format=markdown`),
  };

  billing = {
    status: async () => this.request<BillingStatus>("GET", "/billing/status"),
    checkout: async (interval: "month" | "year") =>
      this.request<{ url: string }>("POST", "/billing/checkout", { interval }),
    portal: async () => this.request<{ url: string }>("POST", "/billing/portal", {}),
  };

  health = {
    check: async () => {
      const response: AxiosResponse<{
        status: string;
        timestamp: string;
        uptime: number;
      }> = await this.client.request({
        method: "GET",
        url: "/health",
      });
      return response.data;
    },
  };
}

// Create and export API client instance
const apiClient = new APIClient();

export const authAPI = apiClient.auth;
export const projectsAPI = apiClient.projects;
export const tasksAPI = apiClient.tasks;
export const timeEntriesAPI = apiClient.timeEntries;
export const reportsAPI = apiClient.reports;
export const favoritesAPI = apiClient.favorites;
export const apiKeysAPI = apiClient.apiKeys;
export const healthAPI = apiClient.health;

export default apiClient;
