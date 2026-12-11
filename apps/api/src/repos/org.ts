import { and, count, eq, schema } from '@awah/db'
import type { Role } from '../auth/rbac'
import { TenantRepository } from './base'

export interface OrgProfile {
  id: string
  slug: string
  name: string
  retentionDays: number
  createdAt: Date
}

export interface MemberRow {
  userId: string
  email: string
  name: string
  role: Role
  joinedAt: Date
}

/** Reads and writes the organization itself and its roster of members. */
export class OrgRepository extends TenantRepository {
  async profile(): Promise<OrgProfile | null> {
    const [row] = await this.db
      .select({
        id: schema.orgs.id,
        slug: schema.orgs.slug,
        name: schema.orgs.name,
        retentionDays: schema.orgs.retentionDays,
        createdAt: schema.orgs.createdAt,
      })
      .from(schema.orgs)
      .where(eq(schema.orgs.id, this.orgId))
      .limit(1)

    return row ?? null
  }

  async update(patch: { name?: string; retentionDays?: number }): Promise<OrgProfile | null> {
    const [row] = await this.db
      .update(schema.orgs)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(schema.orgs.id, this.orgId))
      .returning({
        id: schema.orgs.id,
        slug: schema.orgs.slug,
        name: schema.orgs.name,
        retentionDays: schema.orgs.retentionDays,
        createdAt: schema.orgs.createdAt,
      })

    return row ?? null
  }

  async listMembers(): Promise<MemberRow[]> {
    return this.db
      .select({
        userId: schema.users.id,
        email: schema.users.email,
        name: schema.users.name,
        role: schema.memberships.role,
        joinedAt: schema.memberships.createdAt,
      })
      .from(schema.memberships)
      .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
      .where(eq(schema.memberships.orgId, this.orgId))
  }

  async addMember(userId: string, role: Role): Promise<void> {
    await this.db
      .insert(schema.memberships)
      .values({ orgId: this.orgId, userId, role })
      .onConflictDoUpdate({
        target: [schema.memberships.orgId, schema.memberships.userId],
        set: { role, updatedAt: new Date() },
      })
  }

  async setRole(userId: string, role: Role): Promise<boolean> {
    const rows = await this.db
      .update(schema.memberships)
      .set({ role, updatedAt: new Date() })
      .where(and(eq(schema.memberships.orgId, this.orgId), eq(schema.memberships.userId, userId)))
      .returning({ id: schema.memberships.id })

    return rows.length > 0
  }

  async removeMember(userId: string): Promise<boolean> {
    const rows = await this.db
      .delete(schema.memberships)
      .where(and(eq(schema.memberships.orgId, this.orgId), eq(schema.memberships.userId, userId)))
      .returning({ id: schema.memberships.id })

    return rows.length > 0
  }

  /**
   * Changes or removes a membership without ever leaving the org with no owner.
   *
   * Counting owners and then writing, in two statements, let two concurrent
   * requests each see "two owners left" and each remove one. Here the owner
   * rows are locked first, so the second request waits, sees the first one's
   * result and is refused.
   *
   * `role: null` removes the member. Returns the previous role, or null when
   * the user was not a member.
   */
  async changeMembership(
    userId: string,
    role: Role | null,
  ): Promise<{ previous: Role | null; refused: 'last_owner' | null }> {
    return this.db.transaction(async (tx) => {
      const owners = await tx
        .select({ userId: schema.memberships.userId })
        .from(schema.memberships)
        .where(and(eq(schema.memberships.orgId, this.orgId), eq(schema.memberships.role, 'owner')))
        .for('update')

      const [member] = await tx
        .select({ role: schema.memberships.role })
        .from(schema.memberships)
        .where(and(eq(schema.memberships.orgId, this.orgId), eq(schema.memberships.userId, userId)))
        .for('update')
      if (!member) return { previous: null, refused: null }

      const losesOwner = member.role === 'owner' && role !== 'owner'
      if (losesOwner && owners.length <= 1) {
        return { previous: member.role as Role, refused: 'last_owner' }
      }

      const where = and(
        eq(schema.memberships.orgId, this.orgId),
        eq(schema.memberships.userId, userId),
      )
      if (role === null) {
        await tx.delete(schema.memberships).where(where)
      } else {
        await tx.update(schema.memberships).set({ role, updatedAt: new Date() }).where(where)
      }
      return { previous: member.role as Role, refused: null }
    })
  }

  /**
   * Used to keep the organization from ending up with no owner — demoting or
   * removing the last owner would leave the org with nobody able to run it.
   */
  async ownerCount(): Promise<number> {
    const [row] = await this.db
      .select({ value: count() })
      .from(schema.memberships)
      .where(and(eq(schema.memberships.orgId, this.orgId), eq(schema.memberships.role, 'owner')))

    return row?.value ?? 0
  }
}
