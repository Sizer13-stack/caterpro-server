import { Router } from 'express';
import { z } from 'zod';
import Stripe from 'stripe';
import { col, auth, oid, fail } from './lib.js';

const r = Router();
const stripe = () => new Stripe(process.env.STRIPE_SECRET_KEY);
const scope = (u) => (u.role === 'admin' ? {} : u.role === 'manager' ? { managerId: u.id } : { customerId: u.id });
const find = async (req) => await col('bookings').findOne({ _id: oid(req.params.id), ...scope(req.user) }) || fail(404, 'Booking not found');
const schema = z.object({
  packageId: z.string(), eventType: z.string().min(2), eventDate: z.coerce.date().min(new Date(Date.now() - 6e4), 'Date must be in the future').or(z.coerce.date().refine((d) => d > new Date(), 'Date must be in the future')),
  location: z.string().min(5), guests: z.number().int().positive(), notes: z.string().max(1000).optional()
});

r.post('/', auth('customer'), async (req, res) => {
  const data = schema.parse(req.body);
  if (data.eventDate <= new Date()) fail(400, 'Date must be in the future');
  const pkg = await col('packages').findOne({ _id: oid(data.packageId), available: true, deleted: { $ne: true } }) || fail(404, 'Package not found');
  if (data.guests < pkg.minGuests) fail(400, `Minimum ${pkg.minGuests} guests`);
  const doc = { ...data, customerId: req.user.id, customerName: req.user.name, managerId: pkg.managerId,
    package: { name: pkg.name, pricePerPerson: pkg.pricePerPerson, menu: pkg.menu },
    total: pkg.pricePerPerson * data.guests, status: 'Pending', paymentStatus: 'Pending', createdAt: new Date() };
  const { insertedId } = await col('bookings').insertOne(doc);
  res.status(201).json({ ...doc, _id: insertedId });
});
r.get('/', auth(), async (req, res) => res.json(await col('bookings').find(scope(req.user)).sort({ createdAt: -1 }).toArray()));
r.get('/:id', auth(), async (req, res) => res.json(await find(req)));

const flow = { Pending: ['Confirmed', 'Rejected'], Confirmed: ['Preparation'], Preparation: ['In Progress'], 'In Progress': ['Completed'] };
r.patch('/:id/status', auth('manager', 'customer'), async (req, res) => {
  const b = await find(req), next = req.body?.status;
  const ok = req.user.role === 'customer' ? b.status === 'Pending' && next === 'Cancelled' : flow[b.status]?.includes(next);
  if (!ok) fail(400, `Cannot change ${b.status} to ${next}`);
  const out = await col('bookings').updateOne({ _id: b._id, status: b.status }, { $set: { status: next } });
  if (!out.modifiedCount) fail(409, 'Booking changed, refresh and retry');
  if (req.user.role === 'manager') await col('notifications').insertOne({ userId: b.customerId, text: `${b.package.name}: booking is now ${next}`, read: false });
  res.json({ ok: true });
});

const notify = (userId, text) => col('notifications').insertOne({ userId, text, read: false });
async function settle(b, session) {
  if (session.payment_status !== 'paid' || session.metadata.bookingId !== String(b._id) || session.amount_total !== Math.round(b.total * 100)) return false;
  await col('transactions').updateOne({ transactionId: session.id }, { $set: { status: 'Paid', paymentIntent: session.payment_intent }, $setOnInsert: {
    bookingId: String(b._id), customerId: b.customerId, customerName: b.customerName, managerId: b.managerId,
    amount: b.total, method: 'Stripe', createdAt: new Date() } }, { upsert: true });
  await col('bookings').updateOne({ _id: b._id }, { $set: { paymentStatus: 'Paid' } });
  await notify(b.customerId, `Payment received for ${b.package.name}`);
  return true;
}
r.post('/:id/pay', auth('customer'), async (req, res) => {
  const b = await find(req);
  if (b.status !== 'Completed') fail(400, 'Payment opens after the event is completed');
  if (b.paymentStatus === 'Paid') fail(409, 'Already paid');
  if (b.paymentStatus === 'Refunded') fail(409, 'This booking was refunded');
  if (b.sessionId) {
    const old = await stripe().checkout.sessions.retrieve(b.sessionId);
    if (await settle(b, old)) fail(409, 'Already paid');
    if (old.status === 'open') return res.json({ url: old.url });
    await col('transactions').updateOne({ transactionId: old.id }, { $set: { status: 'Failed' } });
  }
  const back = `${process.env.CLIENT_URL}/dashboard/customer/bookings/${b._id}`;
  const s = await stripe().checkout.sessions.create({
    mode: 'payment', success_url: `${back}?session_id={CHECKOUT_SESSION_ID}`, cancel_url: back, metadata: { bookingId: String(b._id) },
    line_items: [{ quantity: 1, price_data: { currency: 'bdt', unit_amount: Math.round(b.total * 100), product_data: { name: b.package.name } } }]
  }, { idempotencyKey: `pay-${b._id}-${b.sessionId || 'first'}` });
  await col('bookings').updateOne({ _id: b._id }, { $set: { sessionId: s.id } });
  await col('transactions').updateOne({ transactionId: s.id }, { $setOnInsert: { bookingId: String(b._id), customerId: b.customerId, customerName: b.customerName, managerId: b.managerId, amount: b.total, method: 'Stripe', status: 'Pending', createdAt: new Date() } }, { upsert: true });
  res.json({ url: s.url });
});
r.post('/:id/verify', auth('customer'), async (req, res) => {
  const b = await find(req);
  if (!b.sessionId) fail(400, 'No payment started');
  if (!(await settle(b, await stripe().checkout.sessions.retrieve(b.sessionId)))) fail(402, 'Payment not completed');
  res.json({ paymentStatus: 'Paid' });
});
export default r;
