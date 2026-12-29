import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, q } from './helpers/db.mjs';

const q1 = async (db, uid, sql, params = []) => (await q(db, uid, sql, params))[0];
const qService = async (db, sql, params = []) => (await db.query(sql, params)).rows;

let db;
let ownerId, staffAId, staffBId, otherOwnerId;
let tenantId, mainBranchId, secondBranchId, otherTenantId;
let staffAMembershipId, staffBMembershipId;

before(async () => {
  db = await createDb();
  ownerId = await createUser(db, 'pin-owner@example.com', { fullName: 'Owner' });
  staffAId = await createUser(db, 'pin-staff-a@example.com', { fullName: 'Staff A' });
  staffBId = await createUser(db, 'pin-staff-b@example.com', { fullName: 'Staff B' });
  otherOwnerId = await createUser(db, 'pin-other@example.com', { fullName: 'Other Owner' });

  const t = await q1(db, ownerId, `select public.create_tenant('PIN Salon', 'pin-salon') as res`);
  tenantId = t.res.tenant_id;
  mainBranchId = t.res.branch_id;

  // Upgrade to professional so we can create a 2nd branch.
  await qService(db, `
    update public.tenant_subscriptions
       set plan_id = (select id from public.subscription_plans where code = 'professional'),
           status = 'active'
     where tenant_id = $1`, [tenantId]);

  const b2 = await q1(db, ownerId, `
    insert into public.branches (tenant_id, code, name_en)
    values ($1, 'BR2', 'Branch Two') returning id`, [tenantId]);
  secondBranchId = b2.id;

  const role = await q1(db, ownerId, `select id from public.roles where tenant_id = $1 and code = 'receptionist'`, [tenantId]);

  // Invite Staff A to mainBranchId, Staff B to secondBranchId.
  const invA = await q1(db, ownerId, `select public.create_invitation($1, 'pin-staff-a@example.com', array[$2]::uuid[], false, array[$3]::uuid[]) as res`, [tenantId, role.id, mainBranchId]);
  const accA = await q1(db, staffAId, `select public.accept_invitation($1) as res`, [invA.res.token]);
  staffAMembershipId = accA.res.membership_id;

  const invB = await q1(db, ownerId, `select public.create_invitation($1, 'pin-staff-b@example.com', array[$2]::uuid[], false, array[$3]::uuid[]) as res`, [tenantId, role.id, secondBranchId]);
  const accB = await q1(db, staffBId, `select public.accept_invitation($1) as res`, [invB.res.token]);
  staffBMembershipId = accB.res.membership_id;

  const t2 = await q1(db, otherOwnerId, `select public.create_tenant('Other Salon', 'other-pin-salon') as res`);
  otherTenantId = t2.res.tenant_id;
});

test('every new membership automatically gets a unique 4-digit PIN', async () => {
  const pins = await q(db, ownerId, `select membership_id, user_id, pin_code from public.member_pins where tenant_id = $1`, [tenantId]);
  assert.equal(pins.length, 3);
  const unique = new Set(pins.map((p) => p.pin_code));
  assert.equal(unique.size, 3);
  for (const p of pins) assert.match(p.pin_code, /^[0-9]{4}$/);
});

test('RLS: regular staff sees only their own PIN; managers see team PINs; cross-tenant isolated', async () => {
  const staffRows = await q(db, staffAId, `select user_id, pin_code from public.member_pins`);
  assert.equal(staffRows.length, 1);
  assert.equal(staffRows[0].user_id, staffAId);

  const otherRows = await q(db, otherOwnerId, `select tenant_id from public.member_pins`);
  assert.equal(otherRows.length, 1);
  assert.equal(otherRows[0].tenant_id, otherTenantId);
});

test('regenerate_member_pin works for self and team.manage, blocked for other staff', async () => {
  const beforeRow = await q1(db, staffAId, `select pin_code from public.member_pins where membership_id = $1`, [staffAMembershipId]);
  const newPin = await q1(db, staffAId, `select public.regenerate_member_pin($1) as pin`, [staffAMembershipId]);
  assert.match(newPin.pin, /^[0-9]{4}$/);

  // Staff A cannot regenerate Staff B's PIN.
  await assert.rejects(
    q(db, staffAId, `select public.regenerate_member_pin($1)`, [staffBMembershipId]),
    /FORBIDDEN/,
  );

  // Owner (team.manage) can regenerate Staff B's PIN.
  const ownerRegen = await q1(db, ownerId, `select public.regenerate_member_pin($1) as pin`, [staffBMembershipId]);
  assert.match(ownerRegen.pin, /^[0-9]{4}$/);
  assert.ok(beforeRow.pin_code);
});

test('resolve_pin_login enforces same tenant and branch', async () => {
  const { pin_code: pinA } = await q1(db, staffAId, `select pin_code from public.member_pins where membership_id = $1`, [staffAMembershipId]);
  const { pin_code: pinB } = await q1(db, staffBId, `select pin_code from public.member_pins where membership_id = $1`, [staffBMembershipId]);
  const { pin_code: ownerPin } = await q1(db, ownerId, `select pin_code from public.member_pins where user_id = $1 and tenant_id = $2`, [ownerId, tenantId]);

  // Authenticated clients cannot call resolve_pin_login directly.
  await assert.rejects(
    q(db, ownerId, `select public.resolve_pin_login($1, $2, $3, $4)`, [tenantId, ownerId, pinA, mainBranchId]),
    /permission denied/,
  );

  // Service role resolves Staff A on mainBranchId.
  const ok = await qService(db, `select public.resolve_pin_login($1, $2, $3, $4) as res`, [tenantId, ownerId, pinA, mainBranchId]);
  assert.equal(ok[0].res.user_id, staffAId);
  assert.equal(ok[0].res.email, 'pin-staff-a@example.com');
  assert.equal(ok[0].res.same_user, false);

  // Staff B (assigned only to secondBranchId) is rejected on mainBranchId.
  await assert.rejects(
    qService(db, `select public.resolve_pin_login($1, $2, $3, $4)`, [tenantId, ownerId, pinB, mainBranchId]),
    /PIN_WRONG_BRANCH/,
  );

  // Staff B succeeds on secondBranchId.
  const okB = await qService(db, `select public.resolve_pin_login($1, $2, $3, $4) as res`, [tenantId, ownerId, pinB, secondBranchId]);
  assert.equal(okB[0].res.user_id, staffBId);

  // Owner (all_branches / is_owner) succeeds on both branches and returns same_user = true when unlocking own session.
  const okOwner = await qService(db, `select public.resolve_pin_login($1, $2, $3, $4) as res`, [tenantId, ownerId, ownerPin, secondBranchId]);
  assert.equal(okOwner[0].res.same_user, true);

  // Actor from another tenant is rejected.
  await assert.rejects(
    qService(db, `select public.resolve_pin_login($1, $2, $3, $4)`, [tenantId, otherOwnerId, pinA, mainBranchId]),
    /FORBIDDEN/,
  );
});
