import { useSyncStatus } from '@devmoods/sync-engine/react';
import {
  HiOutlineArrowPath,
  HiOutlineCheck,
  HiOutlineCloud,
  HiOutlineExclamationTriangle,
  HiOutlineSignalSlash,
} from 'react-icons/hi2';

import { sync } from '../sync.js';

const states = {
  offline: { Icon: HiOutlineSignalSlash, label: 'Offline' },
  error: { Icon: HiOutlineExclamationTriangle, label: 'No contact' },
  syncing: { Icon: HiOutlineArrowPath, label: 'Saving' },
  pending: { Icon: HiOutlineCloud, label: 'Saving' },
  synced: { Icon: HiOutlineCheck, label: 'Saved' },
};

/** Whether the others can see what is done here. */
export function SyncBadge({ tripId }: { tripId: string }) {
  const { status, pending } = useSyncStatus(sync, tripId);
  // A sync with nothing to send is nobody's business
  const { Icon, label } =
    states[status === 'syncing' && pending === 0 ? 'synced' : status];

  return (
    <span className="sync-badge" data-status={status} role="status">
      <Icon aria-hidden />
      {label}
      {pending > 0 && (status === 'offline' || status === 'error') && (
        <> · {pending === 1 ? '1 change' : `${pending} changes`} to send</>
      )}
    </span>
  );
}
