import express from 'express';
import cors from 'cors';
import Stripe from 'stripe';
import { z, ZodError } from 'zod';
import { col, auth, oid, fail } from './lib.js';
import packages from './packages.js';
import bookings from './bookings.js';

const app = express();
app.use(cors({ origin: process.env.CLIENT_URL }), express.json({ limit: '100kb' }));
app.get('/', (req, res) => res.send('CaterPro API'));
app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date() }));
app.use('/api/packages', packages);
app.use('/api/bookings', bookings);

const category = z.object({ name: z.string().min(2), description: z.string().min(5), image: z.string().url() });
app.get('/api/categories', async (req, res) => res.json(await col('categories').find().toArray()));
app.post('/api/categories', auth('admin'), async (req, res) => res.status(201).json(await col('categories').insertOne(category.parse(req.body))));
app.put('/api/categories/:id', auth('admin'), async (req, res) => res.json(await col('categories').updateOne({ _id: oid(req.params.id) }, { $set: category.parse(req.body) })));
app.delete('/api/categories/:id', auth('admin'), async (req, res) => res.json(await col('categories').deleteOne({ _id: oid(req.params.id) })));

app.get('/api/users', auth('admin'), async (req, res) => res.json(await col('user').find(req.query.role ? { role: String(req.query.role) } : {}).toArray()));
app.patch('/api/users/:id', auth('admin'), async (req, res) => {
  const data = z.object({ role: z.enum(['customer', 'manager', 'admin']), active: z.boolean() }).partial().parse(req.body);
  if (req.params.id === req.user.id) fail(400, 'You cannot change your own access');
  res.json(await col('user').updateOne({ _id: oid(req.params.id) }, { $set: data }));
});
app.patch('/api/profile', auth(), async (req, res) => {
  const data = z.object({ name: z.string().min(2), image: z.string().url(), phone: z.string(), address: z.string(),
    businessName: z.string(), businessDescription: z.string(), businessImage: z.string().url() }).partial().parse(req.body);
  res.json(await col('user').updateOne({ _id: req.user._id }, { $set: data }));
});
app.get('/api/transactions', auth('admin', 'manager', 'customer'), async (req, res) => {
  const { role, id } = req.user;
  res.json(await col('transactions').find(role === 'admin' ? {} : { [`${role}Id`]: id }).toArray());
});

app.get('/api/stats', auth(), async (req, res) => {
  const { role, id } = req.user;
  const match = role === 'admin' ? {} : { [`${role}Id`]: id };
  const paid = { $match: { paymentStatus: 'Paid' } };
  const [stats] = await col('bookings').aggregate([{ $match: match }, { $facet: {
    total: [{ $count: 'n' }],
    byStatus: [{ $group: { _id: '$status', n: { $sum: 1 } } }],
    revenue: [paid, { $group: { _id: null, sum: { $sum: '$total' } } }],
    monthly: [paid, { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$eventDate' } }, sum: { $sum: '$total' } } }, { $sort: { _id: 1 } }],
    popular: [{ $group: { _id: '$package.name', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 5 }],
    awaitingPayment: [{ $match: { status: 'Completed', paymentStatus: { $ne: 'Paid' } } }]
  } }]).toArray();
  res.json(stats);
});

app.post('/api/assistant', async (req, res) => {
  const message = z.string().min(2).max(1000).parse(req.body?.message);
  const list = await col('packages').find({ available: true, deleted: { $ne: true } },
    { projection: { name: 1, category: 1, pricePerPerson: 1, minGuests: 1, 'menu.name': 1 } }).limit(50).toArray();
  const system = `You are CaterPro Assistant. Recommend only from this data and never invent prices or availability. Total = pricePerPerson x guests (BDT). Booking: request, manager accepts, event completed, then full payment online. Data: ${JSON.stringify(list)}`;
  const g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({ system_instruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: message }] }] })
  });
  if (!g.ok) console.error('Gemini error', g.status, await g.text());
  const reply = g.ok && (await g.json()).candidates?.[0]?.content?.parts?.map((p) => p.text).join('');
  if (!reply) fail(502, 'Assistant is unavailable, please try again');
  res.json({ reply });
});

app.get('/api/reviews', async (req, res) => res.json(await col('reviews').find({}, { projection: { customerId: 0 } }).sort({ _id: -1 }).limit(6).toArray()));
app.post('/api/bookings/:id/review', auth('customer'), async (req, res) => {
  const data = z.object({ rating: z.number().int().min(1).max(5), comment: z.string().min(5).max(500) }).parse(req.body);
  const b = await col('bookings').findOne({ _id: oid(req.params.id), customerId: req.user.id, status: 'Completed' }) || fail(400, 'Only completed bookings can be reviewed');
  const out = await col('reviews').updateOne({ _id: b._id }, { $setOnInsert: { ...data, customerId: req.user.id, name: req.user.name, packageName: b.package.name } }, { upsert: true });
  if (!out.upsertedCount) fail(409, 'Already reviewed');
  res.status(201).json({ ok: true });
});
app.post('/api/messages', async (req, res) => {
  const data = z.object({ name: z.string().min(2), email: z.string().email(), message: z.string().min(10).max(1000) }).parse(req.body);
  await col('messages').insertOne({ ...data, createdAt: new Date() });
  res.status(201).json({ ok: true });
});

app.get('/api/profile', auth(), (req, res) => res.json(req.user));
app.get('/api/notifications', auth(), async (req, res) => {
  const list = await col('notifications').find({ userId: req.user.id, read: false }).toArray();
  await col('notifications').updateMany({ _id: { $in: list.map((n) => n._id) } }, { $set: { read: true } });
  res.json(list);
});
app.post('/api/bookings/:id/report', auth('customer', 'manager'), async (req, res) => {
  const issue = z.string().min(5).max(500).parse(req.body?.issue);
  const out = await col('bookings').updateOne({ _id: oid(req.params.id), [`${req.user.role}Id`]: req.user.id }, { $set: { issue, issueStatus: 'Open' } });
  if (!out.matchedCount) fail(404, 'Booking not found');
  res.json({ ok: true });
});
app.patch('/api/bookings/:id/moderate', auth('admin'), async (req, res) => {
  const action = z.enum(['resolve', 'cancel']).parse(req.body?.action);
  const q = { _id: oid(req.params.id), ...(action === 'cancel' && { paymentStatus: { $ne: 'Paid' } }) };
  const out = await col('bookings').updateOne(q, { $set: action === 'resolve' ? { issueStatus: 'Resolved' } : { status: 'Cancelled' } });
  if (!out.matchedCount) fail(400, 'Refund a paid booking before cancelling it');
  res.json({ ok: true });
});
app.post('/api/transactions/:id/refund', auth('admin'), async (req, res) => {
  const t = await col('transactions').findOne({ _id: oid(req.params.id), status: 'Paid' }) || fail(400, 'Only paid transactions can be refunded');
  await new Stripe(process.env.STRIPE_SECRET_KEY).refunds.create({ payment_intent: t.paymentIntent }, { idempotencyKey: `refund-${t._id}` });
  await col('transactions').updateOne({ _id: t._id }, { $set: { status: 'Refunded' } });
  await col('bookings').updateOne({ _id: oid(t.bookingId) }, { $set: { paymentStatus: 'Refunded' } });
  res.json({ ok: true });
});

app.use((req, res) => res.status(404).json({ message: 'Not found' }));
app.use((err, req, res, next) => {
  if (err instanceof ZodError) return res.status(400).json({ message: err.issues[0].message, issues: err.issues });
  if (!err.status) console.error(err);
  res.status(err.status || 500).json({ message: err.status ? err.message : 'Server error' });
});
if (!process.env.VERCEL) app.listen(process.env.PORT || 5000);
export default app;