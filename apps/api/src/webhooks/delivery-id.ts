/**
 * Allowed X-GitHub-Delivery format: 1–128 characters from A-Z, a-z, 0-9,
 * `-`, and `_`. GitHub delivery IDs are GUIDs, and the ID is used as the
 * BullMQ job ID, which must not contain `:`.
 */
const DELIVERY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Matches strings made only of decimal digits. */
const ALL_DIGITS_PATTERN = /^\d+$/;

/**
 * Returns true when `id` is safe to store and use as a BullMQ job ID.
 * All-digit IDs are rejected because BullMQ refuses integer custom job IDs.
 * Never throws for any string input.
 */
export function isValidDeliveryId(id: string): boolean {
  return DELIVERY_ID_PATTERN.test(id) && !ALL_DIGITS_PATTERN.test(id);
}
