import { MongoClient, ObjectId } from 'mongodb';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export const db = new MongoClient(process.env.MONGODB_URI).db(process.env.DB_NAME);
export const col = (n) => db.collection(n);
export const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
export const oid = (v) => (ObjectId.isValid(v) ? new ObjectId(v) : fail(400, 'Invalid id'));

const url = process.env.CLIENT_URL;
const jwks = createRemoteJWKSet(new URL(`${url}/api/auth/jwks`));

// Role is read from the database, so role changes and deactivation apply at once.
export const auth = (...roles) => async (req, res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) fail(401, 'Login required');
  const { payload } = await jwtVerify(token, jwks, { issuer: url, audience: url })
    .catch(() => fail(401, 'Invalid or expired token'));
  const user = await col('user').findOne({ _id: oid(payload.sub) });
  if (!user || user.active === false) fail(403, 'Account unavailable');
  user.id = String(user._id);
  user.role ||= 'customer';
  if (roles.length && !roles.includes(user.role)) fail(403, 'Forbidden');
  req.user = user;
  next();
};
col('packages').createIndex({ category: 1, pricePerPerson: 1 }).catch(() => {});
col('bookings').createIndex({ customerId: 1 }).catch(() => {});
col('bookings').createIndex({ managerId: 1 }).catch(() => {});
col('transactions').createIndex({ transactionId: 1 }, { unique: true }).catch(() => {});
