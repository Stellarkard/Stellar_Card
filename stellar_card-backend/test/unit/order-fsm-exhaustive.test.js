// Every from/to pair of the order lifecycle FSM (#620).

require('../helpers/env');

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { db, resetDb, seedOrder } = require('../helpers/app');
const {
  ORDER_TRANSITIONS,
  InvalidOrderTransitionError,
  transitionOrder,
} = require('../../src/orders/core');

const STATES = Object.keys(ORDER_TRANSITIONS);
const statusOf = (id) => db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status;

describe('order FSM — every state pair', () => {
  beforeEach(() => resetDb());

  for (const from of STATES) {
    for (const to of STATES) {
      const allowed = ORDER_TRANSITIONS[from].includes(to);
      it(`${from} -> ${to} is ${allowed ? 'applied' : 'rejected'}`, () => {
        const id = seedOrder({ status: from });
        const order = typeof id === 'string' ? id : id.id;
        if (allowed) {
          assert.equal(transitionOrder({ id: order, from, to }), true);
          assert.equal(statusOf(order), to);
        } else {
          assert.throws(() => transitionOrder({ id: order, from, to }), InvalidOrderTransitionError);
          assert.equal(statusOf(order), from);
        }
      });
    }
  }
});
