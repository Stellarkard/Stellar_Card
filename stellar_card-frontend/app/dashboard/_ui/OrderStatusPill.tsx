// Thin wrapper around Pill that does the order-status lookup so every
// page gets consistent labels + tones + pulse state.
//
// `flashKey` (#859): when an order's status changes, pass a new value (a
// counter) and the badge gets a brief pulse ring. Changing the key remounts
// the wrapper so the animation restarts even for back-to-back changes. Leave
// it undefined for no animation. The pulse is disabled for users who prefer
// reduced motion (see .order-status-flash in globals.css).

import { Pill } from './Pill';
import { ORDER_STATUS_PULSING, getOrderStatusLabel, getOrderStatusTone } from '../_lib/constants';

export function OrderStatusPill({ status, flashKey }: { status: string; flashKey?: number }) {
  const pill = (
    <Pill tone={getOrderStatusTone(status)} pulse={ORDER_STATUS_PULSING.has(status)}>
      {getOrderStatusLabel(status)}
    </Pill>
  );
  if (flashKey === undefined) return pill;
  return (
    <span key={flashKey} className="order-status-flash" data-flash="true">
      {pill}
    </span>
  );
}
