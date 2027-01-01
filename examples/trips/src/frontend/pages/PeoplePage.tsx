import {
  Alert,
  Avatar,
  Button,
  Dialog,
  Input,
  ListGroup,
  ListGroupItem,
  ShareButton,
  Stack,
} from '@devmoods/ui';
import { useState } from 'react';
import { useNavigate } from 'react-router';

import { pickChanged } from '../../shared/pickChanged.js';
import { api, getStatus } from '../api.js';
import { TripFormModal } from '../components/TripForm.js';
import {
  useIsOnline,
  usePreloadCsrfToken,
  useRequest,
  useTripContext,
} from '../hooks.js';
import { useUser } from '../session.js';
import { sync } from '../sync.js';
import { deleteTrip, refreshTrips, type Member } from '../trips.js';

type Confirm = { action: 'delete' } | { action: 'remove'; member: Member };

export function PeoplePage() {
  const { tripId, row, role, members } = useTripContext();
  const user = useUser()!;
  const navigate = useNavigate();
  usePreloadCsrfToken();

  const [isEditing, setIsEditing] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);

  const removeMember = useRequest(async (member: Member) => {
    await api('DELETE', `/trips/${tripId}/members/${member.id}`);
    await refreshTrips();
    if (member.id === user.id) {
      await navigate('/');
    }
  });

  return (
    <Stack spacing="l">
      <section aria-labelledby="people">
        <h2 id="people">On the trip</h2>
        {removeMember.error && (
          <Alert intent="error" title={removeMember.error} />
        )}
        <ListGroup>
          {members.map((member) => (
            <ListGroupItem
              key={member.id}
              start={<Avatar name={member.name} size={32} aria-hidden />}
              title={
                member.id === user.id ? `${member.name} (you)` : member.name
              }
              description={
                member.role === 'owner' ? 'Made the trip' : undefined
              }
              end={
                member.role !== 'owner' &&
                (role === 'owner' || member.id === user.id) && (
                  <Button
                    variant="text"
                    size="s"
                    intent="danger"
                    onClick={() => setConfirm({ action: 'remove', member })}
                  >
                    {member.id === user.id ? 'Leave' : 'Remove'}
                  </Button>
                )
              }
            />
          ))}
        </ListGroup>
      </section>

      <Invite tripId={tripId} tripName={row.name} />

      <section aria-labelledby="settings">
        <h2 id="settings">The trip</h2>
        <Stack horizontal spacing="s">
          <Button variant="outlined" onClick={() => setIsEditing(true)}>
            Change name or dates
          </Button>
          {role === 'owner' && (
            <Button
              variant="text"
              intent="danger"
              onClick={() => setConfirm({ action: 'delete' })}
            >
              Delete
            </Button>
          )}
        </Stack>
      </section>

      {isEditing && (
        <TripFormModal
          title="Change the trip"
          trip={row}
          onDismiss={() => setIsEditing(false)}
          onSubmit={(values) => {
            void sync.update(tripId, 'trips', tripId, pickChanged(row, values));
            setIsEditing(false);
          }}
        />
      )}

      {confirm?.action === 'delete' && (
        <Dialog
          isOpen
          intent="danger"
          title="Delete the trip?"
          description="It is deleted for everybody on the trip."
          confirmLabel="Delete trip"
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            await deleteTrip(tripId);
            await navigate('/');
          }}
        />
      )}
      {confirm?.action === 'remove' && (
        <Dialog
          isOpen
          intent="danger"
          title={
            confirm.member.id === user.id
              ? 'Leave the trip?'
              : `Remove ${confirm.member.name}?`
          }
          description="What they should bring goes back on the list. Expenses are kept."
          confirmLabel={confirm.member.id === user.id ? 'Leave' : 'Remove'}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            await removeMember.run(confirm.member);
            setConfirm(null);
          }}
        />
      )}
    </Stack>
  );
}

async function makeInvite(tripId: string) {
  const post = () => api<{ url: string }>('POST', `/trips/${tripId}/invites`);

  // At the same time, since the server most often has the trip
  const synced = sync.sync(tripId);
  try {
    return (await post()).url;
  } catch (error) {
    if (getStatus(error) !== 404) {
      throw error;
    }
    // The server may not have heard of the trip yet. The sync sends it.
    await synced;
    return (await post()).url;
  }
}

function Invite({ tripId, tripName }: { tripId: string; tripName: string }) {
  const isOnline = useIsOnline();
  const [url, setUrl] = useState<string | null>(null);

  const invite = useRequest(async () => {
    setUrl(await makeInvite(tripId));
  });

  return (
    <section aria-labelledby="invite">
      <h2 id="invite">Invite</h2>
      {invite.error && <Alert intent="error" title={invite.error} />}
      {url ? (
        <Stack horizontal spacing="s" alignItems="flex-end">
          <Input
            readOnly
            label="Send this link to the ones who come along"
            hint="It works for 14 days."
            value={url}
            onFocus={(event) => event.target.select()}
          />
          <ShareButton title={tripName} url={url} />
        </Stack>
      ) : (
        <Stack spacing="s">
          <Button
            disabled={!isOnline}
            isPending={invite.isPending}
            onClick={() => void invite.run()}
          >
            Make a link
          </Button>
          {!isOnline && (
            <p className="dmk-text-muted">You need to be online for this.</p>
          )}
        </Stack>
      )}
    </section>
  );
}
