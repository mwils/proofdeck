import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { Actor } from '@proofdeck/shared';

const IdentityFileSchema = z.object({ id: z.string().startsWith('user:'), displayName: z.string().min(1) });

/**
 * The local person every command is attributed to. There is no login: the
 * daemon is loopback-only and has one user. Their id is generated once and
 * kept in a file, so it stays the same when the display name changes.
 */
export class Identity {
  private actor: Actor;

  constructor(private readonly path: string | null) {
    this.actor = this.read() ?? { id: `user:${randomUUID()}`, displayName: userInfo().username };
    this.write();
  }

  get current(): Actor {
    return this.actor;
  }

  rename(displayName: string): Actor {
    this.actor = { id: this.actor.id, displayName };
    this.write();
    return this.actor;
  }

  private read(): Actor | null {
    if (!this.path) return null;
    try {
      return IdentityFileSchema.parse(JSON.parse(readFileSync(this.path, 'utf8')));
    } catch {
      return null;
    }
  }

  private write(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(this.actor, null, 2)}\n`);
  }
}
