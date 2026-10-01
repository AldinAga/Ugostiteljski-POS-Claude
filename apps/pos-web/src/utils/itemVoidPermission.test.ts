import { describe, expect, it } from 'vitest';
import { canVoidItem } from './itemVoidPermission';

/**
 * Ruling: taking back a line not yet sent needs orders.add_item; voiding a line already in the
 * kitchen needs orders.cancel_sent_item. The till hides the control from whoever the gateway
 * would refuse, and treats a missing permission list as "not allowed".
 */
describe('canVoidItem', () => {
  it('a waiter (orders.add_item) may remove a pending item', () => {
    expect(canVoidItem(['orders.add_item'], 'pending')).toBe(true);
  });

  it('a waiter may not void a sent item', () => {
    expect(canVoidItem(['orders.add_item'], 'sent')).toBe(false);
  });

  it('a manager (orders.cancel_sent_item) may void a sent item', () => {
    expect(canVoidItem(['orders.add_item', 'orders.cancel_sent_item'], 'sent')).toBe(true);
  });

  it('orders.cancel_sent_item alone does not cover a pending item', () => {
    expect(canVoidItem(['orders.cancel_sent_item'], 'pending')).toBe(false);
  });

  it('no permission list (lookup failed) allows nothing', () => {
    expect(canVoidItem(undefined, 'pending')).toBe(false);
    expect(canVoidItem(undefined, 'sent')).toBe(false);
  });

  it('a voided line has no void control', () => {
    expect(canVoidItem(['orders.add_item', 'orders.cancel_sent_item'], 'voided')).toBe(false);
  });
});
