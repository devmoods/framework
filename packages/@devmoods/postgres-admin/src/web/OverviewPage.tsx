import { Button, Stack } from '@devmoods/ui';
import { Link } from 'react-router';

import { useDatabase } from './queries.js';
import { useTableConfig } from './state.js';

export function OverviewPage() {
  const { data: database, refetch, isFetching } = useDatabase();
  const tableConfig = useTableConfig();

  return (
    <main>
      <Stack horizontal justifyContent="space-between" alignItems="center">
        <div>
          <h1 className="dmk-text-title2">{database.databaseName}</h1>
          <p className="dmk-text-muted">{database.tableIds.length} tables</p>
        </div>
        <Button
          variant="outlined"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          {isFetching ? 'Refreshing…' : 'Refresh schema'}
        </Button>
      </Stack>

      <Stack marginTop="l" spacing="s">
        {database.tableIds.map((tableId) => (
          <Button
            key={tableId}
            as={Link}
            to={encodeURIComponent(tableId)}
            variant="text"
            style={{ justifyContent: 'space-between' }}
          >
            <span>{tableConfig[tableId]?.displayName || tableId}</span>
            <span className="dmk-text-muted">
              {database.rowCounts[tableId]} rows
            </span>
          </Button>
        ))}
      </Stack>
    </main>
  );
}
