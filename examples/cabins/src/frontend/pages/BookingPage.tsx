import {
  Alert,
  Button,
  DescriptionItem,
  DescriptionList,
  Dialog,
  Input,
  Money,
  Rating,
  Stack,
  useModal,
  useRatingState,
  useToast,
} from '@devmoods/ui';
import {
  Link,
  useLoaderData,
  useRevalidator,
  useSearchParams,
  type LoaderFunctionArgs,
} from 'react-router';

import { countNights, formatDateRange } from '../../shared/dates.js';
import { Seo } from '../components/Seo.js';
import { fetch, getErrorMessage, load } from '../fetch.js';
import { type Booking } from '../models.js';
import { getSavedBooking, showSavedBooking } from '../savedBooking.js';
import { useForm } from '../useForm.js';

export async function bookingLoader({ request, params }: LoaderFunctionArgs) {
  return {
    booking:
      getSavedBooking(params.id) ??
      (await load<Booking>(request, `/bookings/${params.id}`)),
  };
}

export function BookingPage() {
  const { booking } = useLoaderData<typeof bookingLoader>();
  const [searchParams] = useSearchParams();

  return (
    <div className="narrow">
      <Seo title={`Your stay at ${booking.cabin.name}`} noIndex />
      <Stack spacing="l">
        <Link to="/bookings">All my stays</Link>
        {booking.status === 'cancelled' ? (
          <Alert intent="warning" title="This stay is cancelled" />
        ) : (
          searchParams.has('new') && (
            <Alert intent="success" title="The cabin is yours">
              We have sent you an email with the details.
            </Alert>
          )
        )}
        <h1>{booking.cabin.name}</h1>
        <DescriptionList divided>
          <DescriptionItem label="Dates">
            {formatDateRange(booking.checkIn, booking.checkOut)}
          </DescriptionItem>
          <DescriptionItem label="Nights">
            {countNights(booking.checkIn, booking.checkOut)}
          </DescriptionItem>
          <DescriptionItem label="Guests">{booking.guests}</DescriptionItem>
          <DescriptionItem label="Where">
            {booking.cabin.region}
          </DescriptionItem>
          <DescriptionItem label="Price">
            <Money value={booking.totalPrice} fractionDigits={0} />
          </DescriptionItem>
        </DescriptionList>
        <Stack horizontal spacing="s">
          <Button
            as={Link}
            to={`/cabins/${booking.cabin.slug}`}
            variant="outlined"
          >
            See the cabin
          </Button>
          {booking.canCancel && <CancelButton booking={booking} />}
        </Stack>
        {booking.canReview && <ReviewForm booking={booking} />}
      </Stack>
    </div>
  );
}

function CancelButton({ booking }: { booking: Booking }) {
  const modal = useModal();
  const toast = useToast();
  const revalidator = useRevalidator();

  const cancel = async () => {
    try {
      const response = await fetch<Booking>(`/bookings/${booking.id}`, {
        method: 'DELETE',
      });
      await showSavedBooking(response.jsonData!, revalidator.revalidate);
    } catch (error) {
      toast({
        title: 'Could not cancel',
        description: getErrorMessage(error),
        intent: 'error',
      });
    }
    modal.dismiss();
  };

  return (
    <>
      <Button variant="text" intent="danger" onClick={modal.open}>
        Cancel stay
      </Button>
      <Dialog
        isOpen={modal.isOpen}
        intent="danger"
        title="Cancel the stay?"
        description={`Others can book ${booking.cabin.name} right away.`}
        confirmLabel="Cancel stay"
        cancelLabel="Keep it"
        onCancel={modal.dismiss}
        onConfirm={cancel}
      />
    </>
  );
}

function ReviewForm({ booking }: { booking: Booking }) {
  const rating = useRatingState(5);
  const toast = useToast();
  const revalidator = useRevalidator();
  const form = useForm(async ({ title, content }) => {
    await fetch(`/cabins/${encodeURIComponent(booking.cabin.slug)}/reviews`, {
      method: 'POST',
      body: JSON.stringify({
        bookingId: booking.id,
        rating: rating.value,
        title,
        content,
      }),
    });
    toast({
      title: 'Thank you',
      description: 'Your review is in the guest book.',
      intent: 'success',
    });
    await revalidator.revalidate();
  });

  return (
    <section aria-labelledby="review-heading">
      <Stack as="form" action={form.action}>
        <h2 id="review-heading">How was it?</h2>
        {form.state === 'error' && <Alert intent="error" title={form.error} />}
        <Rating {...rating} />
        <Input
          name="title"
          label="Title"
          required
          minLength={3}
          maxLength={80}
          defaultValue={form.values.title}
        />
        <Input
          multiline
          name="content"
          label="Tell others about it"
          rows={5}
          required
          minLength={10}
          maxLength={2000}
          defaultValue={form.values.content}
        />
        <Button type="submit" isPending={form.isPending}>
          Publish
        </Button>
      </Stack>
    </section>
  );
}
