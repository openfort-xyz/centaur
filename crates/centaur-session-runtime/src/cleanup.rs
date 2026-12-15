use std::{collections::BTreeSet, time::Duration};

use centaur_sandbox_core::{
    ObservedSandbox, SandboxError, SandboxId, SandboxStatus, WORKFLOW_RUN_ID_LABEL,
};
use centaur_session_sqlx::{PgSessionStore, SessionStoreError};
use tokio::time::{MissedTickBehavior, interval};
use tracing::{info, warn};

use crate::{RuntimeContext, SessionRuntimeError, record_idle_pause};

const COMPONENT_LABEL: &str = "centaur.ai/component";
const WORKFLOW_RUN_COMPONENT: &str = "workflow-run";

#[derive(Clone, Copy, Debug)]
pub struct SessionSandboxCleanupConfig {
    /// How often to sweep. `None` disables the cleanup worker entirely.
    pub interval: Option<Duration>,
    /// Pause session sandboxes whose latest execution has been terminal longer
    /// than this. `None` disables the idle backstop arm.
    pub idle_backstop: Option<Duration>,
}

impl SessionSandboxCleanupConfig {
    pub fn is_enabled(&self) -> bool {
        self.interval.is_some()
    }
}

#[derive(Debug, Default)]
pub struct SessionSandboxCleanupReport {
    pub stopped_orphans: usize,
    pub failed_orphans: usize,
    pub idle_pause_attempts: usize,
    pub failed_idle_pauses: usize,
}

pub struct SessionSandboxCleanupWorker {
    ctx: RuntimeContext,
    config: SessionSandboxCleanupConfig,
    pending_orphans: BTreeSet<String>,
}

impl SessionSandboxCleanupWorker {
    pub(crate) fn new(ctx: RuntimeContext, config: SessionSandboxCleanupConfig) -> Self {
        Self {
            ctx,
            config,
            pending_orphans: BTreeSet::new(),
        }
    }

    pub(crate) fn spawn(mut self) {
        let Some(interval_duration) = self.config.interval else {
            return;
        };
        tokio::spawn(async move {
            let mut tick = interval(interval_duration);
            tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                if let Err(error) = self.reap_once().await {
                    warn!(%error, "session sandbox cleanup worker sweep failed");
                }
            }
        });
    }

    pub(crate) async fn reap_once(
        &mut self,
    ) -> Result<SessionSandboxCleanupReport, SessionRuntimeError> {
        let mut report = SessionSandboxCleanupReport::default();
        self.reap_unreferenced_sandboxes(&mut report).await?;
        self.pause_idle_sandboxes(&mut report).await?;
        Ok(report)
    }

    async fn reap_unreferenced_sandboxes(
        &mut self,
        report: &mut SessionSandboxCleanupReport,
    ) -> Result<(), SessionRuntimeError> {
        let referenced = self
            .ctx
            .store
            .list_referenced_sandbox_ids()
            .await?
            .into_iter()
            .collect::<BTreeSet<_>>();
        let observed = self.ctx.manager.list_observed().await?;
        let orphans =
            select_orphan_reap_candidates(&observed, &referenced, &mut self.pending_orphans);
        let hosts = terminal_workflow_hosts(&self.ctx.store, &observed, &referenced)
            .await
            .unwrap_or_else(|error| {
                warn!(%error, "failed to check workflow host ownership");
                Vec::new()
            });

        for (sandbox_id, reason) in orphans
            .into_iter()
            .map(|id| (id, "unreferenced"))
            .chain(hosts.into_iter().map(|id| (id, "workflow_run_terminal")))
        {
            let id = SandboxId::new(sandbox_id.clone());
            match self.ctx.manager.stop(&id).await {
                Ok(()) | Err(SandboxError::NotFound(_)) => {
                    self.ctx.sandbox_pipes.remove(&sandbox_id);
                    self.pending_orphans.remove(&sandbox_id);
                    report.stopped_orphans += 1;
                    info!(
                        sandbox_id,
                        reason, "session sandbox cleanup worker stopped orphaned sandbox"
                    );
                }
                Err(error) => {
                    report.failed_orphans += 1;
                    warn!(
                        sandbox_id,
                        %error,
                        "session sandbox cleanup worker failed to stop orphaned sandbox"
                    );
                }
            }
        }

        Ok(())
    }

    async fn pause_idle_sandboxes(
        &self,
        report: &mut SessionSandboxCleanupReport,
    ) -> Result<(), SessionRuntimeError> {
        let Some(idle_backstop) = self.config.idle_backstop else {
            return Ok(());
        };
        for candidate in self
            .ctx
            .store
            .list_idle_sandbox_candidates(idle_backstop)
            .await?
        {
            // Code Mode sandboxes never appear here: the query starts from
            // `sessions`, and a Code Mode sandbox has no session row.
            report.idle_pause_attempts += 1;
            if let Err(error) = record_idle_pause(
                &self.ctx,
                &candidate.thread_key,
                &candidate.execution_id,
                &candidate.sandbox_id,
                Some(candidate.idle_timeout),
            )
            .await
            {
                report.failed_idle_pauses += 1;
                warn!(
                    thread_key = %candidate.thread_key,
                    execution_id = %candidate.execution_id,
                    sandbox_id = %candidate.sandbox_id,
                    %error,
                    "session sandbox cleanup worker failed to pause idle sandbox"
                );
            }
        }
        Ok(())
    }
}

/// A worker restart loses the host's stdio handle, but not its attempt label.
async fn terminal_workflow_hosts(
    store: &PgSessionStore,
    observed: &[ObservedSandbox],
    referenced: &BTreeSet<String>,
) -> Result<Vec<String>, SessionStoreError> {
    let hosts = observed.iter().filter_map(|sandbox| {
        if sandbox.labels.get(COMPONENT_LABEL)?.as_str() != WORKFLOW_RUN_COMPONENT
            || centaur_sandbox_core::is_codemode_workload(&sandbox.labels)
            || !matches!(
                sandbox.status,
                SandboxStatus::Running | SandboxStatus::Stopped
            )
            || referenced.contains(sandbox.id.as_str())
        {
            return None;
        }
        let run = sandbox.labels.get(WORKFLOW_RUN_ID_LABEL)?;
        uuid::Uuid::try_parse(run).ok()?;
        Some((run.as_str(), sandbox.id.as_str()))
    });
    let runs = hosts.clone().map(|(run, _)| run).collect::<Vec<_>>();
    if runs.is_empty() {
        return Ok(Vec::new());
    }
    let terminal = store
        .terminal_workflow_run_ids(&runs)
        .await?
        .into_iter()
        .collect::<BTreeSet<_>>();
    Ok(hosts
        .filter(|(run, _)| terminal.contains(*run))
        .map(|(_, id)| id.to_owned())
        .collect())
}

fn select_orphan_reap_candidates(
    observed: &[ObservedSandbox],
    referenced: &BTreeSet<String>,
    pending_orphans: &mut BTreeSet<String>,
) -> Vec<String> {
    let current_orphans = observed
        .iter()
        .filter(|sandbox| orphan_reap_eligible(sandbox, referenced))
        .map(|sandbox| sandbox.id.as_str().to_owned())
        .collect::<BTreeSet<_>>();

    let candidates = current_orphans
        .intersection(pending_orphans)
        .cloned()
        .collect::<Vec<_>>();
    *pending_orphans = current_orphans;
    candidates
}

fn orphan_reap_eligible(sandbox: &ObservedSandbox, referenced: &BTreeSet<String>) -> bool {
    if referenced.contains(sandbox.id.as_str()) {
        return false;
    }
    if sandbox.labels.get(COMPONENT_LABEL).map(String::as_str) == Some(WORKFLOW_RUN_COMPONENT) {
        return false;
    }
    // Code Mode sandboxes are owned by a principal rather than a session, so no
    // session row will ever reference them. The reaper releases a stopped one and
    // the next call replaces it; sweeping them here would fight that path.
    if centaur_sandbox_core::is_codemode_workload(&sandbox.labels) {
        return false;
    }
    // A Stopped sandbox is reaped too: agent-k8s reports a workload pod that
    // exited on its own (OOM, crash) as Stopped while its Sandbox, iron-proxy,
    // and state volume still exist.
    !matches!(sandbox.status, SandboxStatus::Created | SandboxStatus::Gone)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    fn observed(id: &str, status: SandboxStatus) -> ObservedSandbox {
        ObservedSandbox::new(SandboxId::new(id), "test", status)
    }

    fn workflow_observed(id: &str, status: SandboxStatus) -> ObservedSandbox {
        ObservedSandbox::new(SandboxId::new(id), "test", status).with_labels(BTreeMap::from([(
            COMPONENT_LABEL.to_owned(),
            WORKFLOW_RUN_COMPONENT.to_owned(),
        )]))
    }

    fn codemode_observed(id: &str, status: SandboxStatus) -> ObservedSandbox {
        ObservedSandbox::new(SandboxId::new(id), "test", status).with_labels(BTreeMap::from([
            (
                centaur_sandbox_core::WORKLOAD_LABEL.to_owned(),
                centaur_sandbox_core::CODEMODE_WORKLOAD.to_owned(),
            ),
            (COMPONENT_LABEL.to_owned(), "codemode".to_owned()),
        ]))
    }

    fn referenced(ids: &[&str]) -> BTreeSet<String> {
        ids.iter().map(|id| (*id).to_owned()).collect()
    }

    #[test]
    fn orphan_reap_requires_two_consecutive_passes() {
        let observed = [observed("asbx-1", SandboxStatus::Running)];
        let mut pending = BTreeSet::new();

        assert_eq!(
            select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending),
            Vec::<String>::new()
        );
        assert_eq!(
            select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending),
            vec!["asbx-1".to_owned()]
        );
    }

    #[test]
    fn referenced_sandbox_rescues_pending_orphan() {
        let observed = [observed("asbx-1", SandboxStatus::Running)];
        let mut pending = BTreeSet::new();

        select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending);
        assert_eq!(
            select_orphan_reap_candidates(&observed, &referenced(&["asbx-1"]), &mut pending),
            Vec::<String>::new()
        );
        assert!(pending.is_empty());
    }

    #[test]
    fn created_and_gone_sandboxes_are_not_reaped() {
        let observed = [
            observed("asbx-created", SandboxStatus::Created),
            observed("asbx-gone", SandboxStatus::Gone),
        ];
        let mut pending = BTreeSet::from(["asbx-created".to_owned(), "asbx-gone".to_owned()]);

        assert_eq!(
            select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending),
            Vec::<String>::new()
        );
        assert!(pending.is_empty());
    }

    #[test]
    fn stopped_orphan_is_reaped_after_two_passes() {
        let observed = [observed("asbx-stopped", SandboxStatus::Stopped)];
        let mut pending = BTreeSet::new();

        assert_eq!(
            select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending),
            Vec::<String>::new()
        );
        assert_eq!(
            select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending),
            vec!["asbx-stopped".to_owned()]
        );
    }

    #[test]
    fn failed_stop_stays_pending_for_retry() {
        let observed = [observed("asbx-1", SandboxStatus::Running)];
        let mut pending = BTreeSet::from(["asbx-1".to_owned()]);

        assert_eq!(
            select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending),
            vec!["asbx-1".to_owned()]
        );
        assert!(pending.contains("asbx-1"));
    }

    #[test]
    fn vanished_pending_orphan_is_dropped() {
        let mut pending = BTreeSet::from(["asbx-1".to_owned()]);

        assert_eq!(
            select_orphan_reap_candidates(&[], &referenced(&[]), &mut pending),
            Vec::<String>::new()
        );
        assert!(pending.is_empty());
    }

    #[test]
    fn unlabelled_workflow_hosts_are_not_session_orphans() {
        let observed = [workflow_observed("asbx-workflow", SandboxStatus::Running)];
        let mut pending = BTreeSet::new();

        assert!(
            select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending).is_empty()
        );
        assert!(
            select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending).is_empty()
        );
        assert!(pending.is_empty());
    }

    #[tokio::test]
    async fn reaps_the_timed_out_host_but_not_its_running_retry_after_restart() {
        let Ok(url) = std::env::var("SESSION_RUNTIME_TEST_DATABASE_URL") else {
            eprintln!("skipping: SESSION_RUNTIME_TEST_DATABASE_URL not set");
            return;
        };
        let store = PgSessionStore::connect(&url).await.unwrap();
        store
            .run_migrations(centaur_session_sqlx::TextSearchBackend::Postgres)
            .await
            .unwrap();
        let task = uuid::Uuid::new_v4().to_string();
        let failed = uuid::Uuid::new_v4().to_string();
        let retry = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            r#"
            insert into absurd.r_centaur_workflows
                (task_id, run_id, attempt, state, available_at, claim_expires_at, failure_reason)
            values
                ($1::uuid, $2::uuid, 1, 'failed', now(), now() - interval '1 minute', '{"name":"$ClaimTimeout"}'),
                ($1::uuid, $3::uuid, 2, 'running', now(), now() - interval '1 second', null)
            "#,
        )
        .bind(&task)
        .bind(&failed)
        .bind(&retry)
        .execute(store.pool())
        .await
        .unwrap();

        let host = |id, run: &str| {
            let mut sandbox = workflow_observed(id, SandboxStatus::Running);
            sandbox
                .labels
                .insert(WORKFLOW_RUN_ID_LABEL.into(), run.into());
            sandbox
        };
        let observed = [
            host("old", &failed),
            host("retry", &retry),
            host("referenced", &failed),
            host("missing", &uuid::Uuid::new_v4().to_string()),
            host("malformed", "bad-id"),
            workflow_observed("legacy", SandboxStatus::Running),
        ];
        let result = terminal_workflow_hosts(&store, &observed, &referenced(&["referenced"])).await;

        sqlx::query("delete from absurd.r_centaur_workflows where task_id = $1::uuid")
            .bind(task)
            .execute(store.pool())
            .await
            .unwrap();
        assert_eq!(result.unwrap(), ["old"]);
    }

    #[test]
    fn codemode_sandboxes_are_not_session_orphans() {
        let observed = [
            codemode_observed("cm-0123456789abcdef-0123456789", SandboxStatus::Running),
            codemode_observed("cm-fedcba9876543210-0123456789", SandboxStatus::Stopped),
        ];
        let mut pending = BTreeSet::new();

        for _ in 0..3 {
            assert!(
                select_orphan_reap_candidates(&observed, &referenced(&[]), &mut pending).is_empty(),
                "Code Mode sandboxes have no session row; the reaper owns their lifecycle"
            );
        }
        assert!(pending.is_empty());
    }
}
