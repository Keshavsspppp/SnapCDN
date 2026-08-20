// Config is validated at import time, so every module under test needs these
// present. Dummy values: nothing here talks to R2, Mongo or Clerk.
process.env.MONGO_URI ??= 'mongodb://127.0.0.1:27017/cdn-test';
process.env.R2_ACCOUNT_ID ??= 'a'.repeat(32);
process.env.R2_ACCESS_KEY_ID ??= 'b'.repeat(32);
process.env.R2_SECRET_ACCESS_KEY ??= 'c'.repeat(64);
process.env.R2_BUCKET ??= 'test-bucket';
process.env.URL_SIGNING_SECRET ??= 'd'.repeat(64);
process.env.CLERK_SECRET_KEY ??= 'sk_test_unit';
process.env.CLERK_PUBLISHABLE_KEY ??= 'pk_test_unit';
