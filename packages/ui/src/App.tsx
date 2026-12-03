import React, { useEffect } from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import { useDispatch, useSelector } from "react-redux";
import { RootState, AppDispatch } from "./store";
import { getCurrentUser } from "./store/slices/authSlice";
import { useTimer } from "./hooks/useTimer";
import { useSocket } from "./hooks/useSocket";
import { fetchProjects } from "./store/slices/projectsSlice";
import { fetchRunningEntries, syncTimer } from "./store/slices/timerSlice";
import { fetchActiveTimers } from "./store/slices/timersSlice";
import { isElectron } from "./utils/platform";
import { wasRecentlyIdleStopped } from "./hooks/useIdleMonitor";
import Layout from "./components/Layout";
import Login from "./pages/Login";
import Register from "./pages/Register";
import ForgotPassword from "./pages/ForgotPassword";
import ResetPassword from "./pages/ResetPassword";
import Dashboard from "./pages/Dashboard";
import Projects from "./pages/Projects";
import TimeEntries from "./pages/TimeEntries";
import Reports from "./pages/Reports";
import Settings from "./pages/Settings";
import Timesheet from "./pages/Timesheet";
import Billing from "./pages/Billing";
import Integrations from "./pages/Integrations";
import Invoices from "./pages/Invoices";
import Invoice from "./pages/Invoice";
import PublicTimesheet from "./pages/PublicTimesheet";
import ApiTest from "./pages/ApiTest";
import LoadingSpinner from "./components/LoadingSpinner";
import ElectronApp from "./components/electron/ElectronApp";
import "./types/electron.d.ts"; // Import electron types

// Protected Route component
const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { isAuthenticated, isLoading, user, token, hasCheckedAuth } =
    useSelector((state: RootState) => state.auth);

  // Show loading only if we're loading and don't have any user data
  if (isLoading && !user) {
    return <LoadingSpinner />;
  }

  // If we have a token and user data (even if we haven't finished checking), allow access
  // This provides a better UX when we have cached data
  if (token && user) {
    return <>{children}</>;
  }

  // If we have a token but no user data and we're not loading, something went wrong
  if (token && !user && !isLoading && hasCheckedAuth) {
    return <Navigate to="/login" replace />;
  }

  return isAuthenticated ? <>{children}</> : <Navigate to="/login" replace />;
};

// Public Route component (redirect to dashboard if authenticated)
const PublicRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isAuthenticated } = useSelector((state: RootState) => state.auth);

  return isAuthenticated ? (
    <Navigate to="/dashboard" replace />
  ) : (
    <>{children}</>
  );
};

// Component to handle Electron IPC events
const ElectronEventHandler: React.FC = () => {
  const dispatch = useDispatch<AppDispatch>();
  const navigate = useNavigate();
  const { isAuthenticated } = useSelector((state: RootState) => state.auth);
  const { projects } = useSelector((state: RootState) => state.projects);

  // Use centralized timer hook
  const { isRunning, currentEntry, startTimer, stopTimer } = useTimer();

  useEffect(() => {
    // Setup Electron IPC listeners
    if (window.electronAPI && isAuthenticated) {
      const handleStartTimer = async () => {
        // Handle start timer from system tray or menu
        // Navigate to dashboard to show timer
        navigate("/dashboard");

        // If timer is already running, don't start a new one
        if (isRunning) {
          return;
        }

        // Load projects if not already loaded
        if (projects.length === 0) {
          await dispatch(fetchProjects());
        }

        // If there are projects, start timer with the first active project
        const activeProjects = projects.filter((p) => p.isActive);
        if (activeProjects.length > 0) {
          try {
            await startTimer({
              projectId: activeProjects[0].id,
              description: "Started from system menu",
            });
          } catch (error) {
            // Error is already logged in the hook
          }
        }
        // No projects available, just navigate to dashboard
        // User will see the project requirement notice
      };

      const handleStopTimer = async () => {
        // Handle stop timer from system tray or menu
        if (isRunning && currentEntry) {
          try {
            await stopTimer();
          } catch (error) {
            // Error is already logged in the hook
          }
        }
      };

      const handleNewProject = () => {
        // Handle new project from menu
        navigate("/projects");
      };

      window.electronAPI.onStartTimer(handleStartTimer);
      window.electronAPI.onStopTimer(handleStopTimer);
      window.electronAPI.onNewProject(handleNewProject);

      // Cleanup listeners on unmount
      return () => {
        if (window.electronAPI) {
          window.electronAPI.removeAllListeners("start-timer");
          window.electronAPI.removeAllListeners("stop-timer");
          window.electronAPI.removeAllListeners("new-project");
        }
      };
    }
  }, [
    dispatch,
    navigate,
    isAuthenticated,
    isRunning,
    currentEntry,
    projects,
    startTimer,
    stopTimer,
  ]);

  return null; // This component doesn't render anything
};

function AppContent() {
  const dispatch = useDispatch<AppDispatch>();
  const { token, hasCheckedAuth, isAuthenticated } = useSelector(
    (state: RootState) => state.auth
  );

  // Initialize Socket.IO connection for real-time sync
  useSocket();

  useEffect(() => {
    // Check if user is authenticated on app start
    if (token && !hasCheckedAuth) {
      // Always verify the token and refresh user data
      // This ensures we have the latest user information and validates the token
      dispatch(getCurrentUser());
    }
  }, [dispatch, token, hasCheckedAuth]);

  // Initialize timer when user is authenticated
  useEffect(() => {
    if (isAuthenticated) {
      dispatch(fetchRunningEntries());
    }
  }, [dispatch, isAuthenticated]);

  // Sync timer when page becomes visible (handles tab switching, window focus, etc.)
  // Both visibilitychange and focus are needed: visibilitychange covers tab switches
  // and most app-resume scenarios, but mobile Safari sometimes only fires focus when
  // returning from the app switcher. A short dedupe window prevents double-fetching
  // when both events fire at the same time.
  useEffect(() => {
    if (!isAuthenticated) return;

    let lastSyncTs = 0;
    const DEDUPE_MS = 2000;

    const syncOnResume = () => {
      if (document.hidden || wasRecentlyIdleStopped()) return;
      const now = Date.now();
      if (now - lastSyncTs < DEDUPE_MS) return;
      lastSyncTs = now;
      dispatch(syncTimer());
      dispatch(fetchRunningEntries());
      // The timer board too: socket events missed while asleep are gone.
      dispatch(fetchActiveTimers());
    };

    const handleVisibilityChange = () => {
      if (!document.hidden) syncOnResume();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", syncOnResume);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", syncOnResume);
    };
  }, [dispatch, isAuthenticated]);

  return (
    <>
      <ElectronEventHandler />
      <Routes>
        {/* Public routes */}
        <Route
          path="/login"
          element={
            <PublicRoute>
              <Login />
            </PublicRoute>
          }
        />
        <Route
          path="/register"
          element={
            <PublicRoute>
              <Register />
            </PublicRoute>
          }
        />
        <Route
          path="/forgot-password"
          element={
            <PublicRoute>
              <ForgotPassword />
            </PublicRoute>
          }
        />
        <Route
          path="/reset-password"
          element={
            <PublicRoute>
              <ResetPassword />
            </PublicRoute>
          }
        />

        {/* Client-facing share link: no login */}
        <Route path="/share/:token" element={<PublicTimesheet />} />

        {/* Protected routes */}
        <Route
          path="/"
          element={
            <ProtectedRoute>
              <Layout />
            </ProtectedRoute>
          }
        >
          <Route index element={<Navigate to="/dashboard" replace />} />
          <Route path="dashboard" element={<Dashboard />} />
          <Route path="projects" element={<Projects />} />
          <Route path="projects/:projectId" element={<Projects />} />
          <Route path="time-entries" element={<TimeEntries />} />
          <Route path="reports" element={<Reports />} />
          <Route path="settings" element={<Settings />} />
          <Route path="timesheet" element={<Timesheet />} />
          <Route path="invoices" element={<Invoices />} />
          <Route path="invoices/:invoiceId" element={<Invoice />} />
          <Route path="billing" element={<Billing />} />
          <Route path="integrations" element={<Integrations />} />
          {(import.meta as any).env.DEV && <Route path="api-test" element={<ApiTest />} />}
        </Route>

        {/* Catch all route */}
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
    </>
  );
}

function App() {
  // If running in Electron, render the dedicated electron interface
  if (isElectron()) {
    return <ElectronApp />;
  }

  // Otherwise, render the browser interface
  return (
    <div className="min-h-screen bg-gray-50 print:min-h-0 print:bg-white">
      <AppContent />
    </div>
  );
}

export default App;
