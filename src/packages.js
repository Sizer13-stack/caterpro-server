import { Router } from 'express';
import { z } from 'zod';
import { col, auth, oid, fail } from './lib.js';

const r = Router();
const item = z.object({ name: z.string().min(2), description: z.string().min(2), category: z.string().min(2), image: z.string().url().or(z.literal('')).optional() });
const schema = z.object({
  name: z.string().min(3), description: z.string().min(10), category: z.string().min(2),
  image: z.string().url(), pricePerPerson: z.number().positive(), minGuests: z.number().int().positive(),
  menu: z.array(item).min(1), info: z.string().optional(), images: z.array(z.string().url()).optional(), available: z.boolean().default(true)
});
const own = (req) => ({ _id: oid(req.params.id), deleted: { $ne: true }, ...(req.user.role === 'manager' && { managerId: req.user.id }) });

r.get('/', async (req, res) => {
  const { search, category, min, max, sort, page = 1, limit = 9 } = req.query;
  const q = { deleted: { $ne: true }, available: true };
  if (search) q.name = { $regex: String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  if (category) q.category = String(category);
  if (min || max) q.pricePerPerson = { ...(min && { $gte: Number(min) }), ...(max && { $lte: Number(max) }) };
  const size = Math.min(Math.max(Number(limit) || 9, 1), 50), p = Math.max(Number(page) || 1, 1);
  const order = sort === 'price_asc' ? { pricePerPerson: 1, _id: 1 } : sort === 'price_desc' ? { pricePerPerson: -1, _id: 1 } : { _id: -1 };
  const [items, total] = await Promise.all([
    col('packages').find(q).sort(order).skip((p - 1) * size).limit(size).toArray(),
    col('packages').countDocuments(q)]);
  res.json({ items, total, page: p, pages: Math.ceil(total / size) });
});
r.get('/mine', auth('manager', 'admin'), async (req, res) =>
  res.json(await col('packages').find({ deleted: { $ne: true }, ...(req.user.role === 'manager' && { managerId: req.user.id }) }).toArray()));
r.get('/:id', async (req, res) => {
  const pkg = await col('packages').findOne({ _id: oid(req.params.id), deleted: { $ne: true }, available: true }) || fail(404, 'Package not found');
  const m = await col('user').findOne({ _id: oid(pkg.managerId) });
  res.json({ ...pkg, business: { name: m?.businessName || m?.name, description: m?.businessDescription } });
});
r.post('/', auth('manager'), async (req, res) => {
  const doc = { ...schema.parse(req.body), managerId: req.user.id, createdAt: new Date() };
  const { insertedId } = await col('packages').insertOne(doc);
  res.status(201).json({ ...doc, _id: insertedId });
});
r.put('/:id', auth('manager', 'admin'), async (req, res) => {
  const out = await col('packages').updateOne(own(req), { $set: schema.parse(req.body) });
  if (!out.matchedCount) fail(404, 'Package not found');
  res.json({ ok: true });
});
r.delete('/:id', auth('manager', 'admin'), async (req, res) => {
  const out = await col('packages').updateOne(own(req), { $set: { deleted: true } });
  if (!out.matchedCount) fail(404, 'Package not found');
  res.json({ ok: true });
});
export default r;
