import { useEffect, useState } from 'react';
import { view } from '@forge/bridge';
import { IssuePanelView } from './views/IssuePanelView';
import { ProjectPageView } from './views/ProjectPageView';
import { ProjectSettingsView } from './views/ProjectSettingsView';
import { EmptyStateCard, ErrorBanner, LoadingState } from './components/ui';

type ForgeViewContext = Awaited<ReturnType<typeof view.getContext>>;

const ISSUE_PANEL_KEY = 'moc-gatekeeper-issue-panel';
const PROJECT_PAGE_KEY = 'moc-gatekeeper-project-page';
const PROJECT_SETTINGS_KEY = 'moc-gatekeeper-project-settings';

export function App() {
  const [context, setContext] = useState<ForgeViewContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const ctx = await view.getContext();
        if (active) setContext(ctx);
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error
              ? err.message
              : 'Failed to load Forge view context from @forge/bridge.'
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  if (loading) {
    return (
      <div className="p-4">
        <LoadingState label="Initializing MOC Safety Gatekeeper..." />
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4">
        <ErrorBanner title="Context Initialization Error" message={error} />
      </div>
    );
  }

  if (!context) {
    return (
      <div className="p-4">
        <EmptyStateCard
          title="Missing Forge Context"
          description="Open this app inside a Jira issue panel, project page, or project settings page."
        />
      </div>
    );
  }

  const moduleKey = context.moduleKey;
  const issueKey = String(context.extension?.issue?.key ?? '').toUpperCase();
  const projectKey = String(context.extension?.project?.key ?? 'MOC').toUpperCase();
  const siteUrl = context.siteUrl;

  if (moduleKey === ISSUE_PANEL_KEY) {
    if (!issueKey) {
      return (
        <div className="p-4">
          <ErrorBanner
            title="Missing Issue Key"
            message="Jira did not provide extension.issue.key for this issue panel context."
          />
        </div>
      );
    }
    return <IssuePanelView issueKey={issueKey} siteUrl={siteUrl} />;
  }

  if (moduleKey === PROJECT_PAGE_KEY) {
    return <ProjectPageView projectKey={projectKey} siteUrl={siteUrl} />;
  }

  if (moduleKey === PROJECT_SETTINGS_KEY) {
    return <ProjectSettingsView projectKey={projectKey} />;
  }

  return (
    <div className="p-4">
      <EmptyStateCard
        title="Unrecognized Module Key"
        description={`No UI route registered for moduleKey "${moduleKey}". Expected one of: ${ISSUE_PANEL_KEY}, ${PROJECT_PAGE_KEY}, ${PROJECT_SETTINGS_KEY}.`}
      />
    </div>
  );
}

export default App;
