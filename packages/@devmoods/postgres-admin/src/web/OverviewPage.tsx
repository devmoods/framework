import {
  Button,
  EmptyState,
  LinkOverlay,
  ListGroup,
  ListGroupItem,
  Stack,
  Text,
} from '@devmoods/ui';
import { Link } from 'react-router';

import { useDatabase } from './queries.js';
import { useTableConfig } from './state.js';

export function OverviewPage() {
  const { data: database, refetch, isFetching } = useDatabase();
  const tableConfig = useTableConfig();
  const tableIds = database.tableIds || [];

  return (
    <main className="overview-page">
      <Stack horizontal justifyContent="space-between" alignItems="center">
        <div>
          <h1 className="dmk-text-title2">{database.databaseName}</h1>
          <Text muted className="tabular-nums">
            {tableIds.length === 1 ? '1 table' : `${tableIds.length} tables`}
          </Text>
        </div>
        <Button
          variant="outlined"
          size="s"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          {isFetching ? 'Refreshing…' : 'Refresh schema'}
        </Button>
      </Stack>

      <div className="dmk-margin-top-l">
        {tableIds.length === 0 ? (
          <EmptyState
            title="No tables found"
            description="This database does not have any visible tables yet."
          />
        ) : (
          <ListGroup>
            {tableIds.map((tableId) => {
              const displayName = tableConfig[tableId]?.displayName || tableId;
              const rowCount = database.rowCounts[tableId] ?? 0;
              return (
                <ListGroupItem
                  key={tableId}
                  title={
                    <LinkOverlay as={Link} to={encodeURIComponent(tableId)}>
                      {displayName}
                    </LinkOverlay>
                  }
                  description={displayName !== tableId ? tableId : undefined}
                  end={
                    <Text muted className="tabular-nums">
                      {rowCount === 1 ? '1 row' : `${rowCount} rows`}
                    </Text>
                  }
                />
              );
            })}
          </ListGroup>
        )}
      </div>
    </main>
  );
}
