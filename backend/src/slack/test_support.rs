use citadel_slack::test_support::{Fixtures, with_fixtures};

struct BackendFixtures;
static FIXTURES: BackendFixtures = BackendFixtures;

#[async_trait::async_trait]
impl Fixtures for BackendFixtures {
    fn max_pool_size(&self) -> usize {
        crate::db::configured_max_pool_size()
    }

    async fn connect(&self, url: &str, pool_size: usize) -> toasty::Result<toasty::Db> {
        crate::db::init_db_with_pool(url, pool_size).await
    }

    fn worker_state(&self, db: toasty::Db) -> citadel_slack::WorkerState {
        let config = crate::config::Config::from_env();
        super::http_state(&crate::state::AppState::new(db, config))
    }
}

pub(super) async fn run<F: std::future::Future>(work: F) -> F::Output {
    with_fixtures(&FIXTURES, super::with_host(work)).await
}
