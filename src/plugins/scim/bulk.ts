/**
 * @module plugins/scim/bulk
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * SCIM 2.0 Bulk operations (RFC 7644 §3.7).
 *
 * Executes operations sequentially. Supports `bulkId` cross-references:
 * a POST with `"bulkId":"abc"` creates a resource; subsequent operations
 * in the same request can reference it as "bulkId:abc" anywhere a SCIM
 * id or member.value is expected (resolved to the concrete id before
 * dispatch).
 */
import type winston from 'winston';

import type { DmRequest } from '../../lib/auth/base.js';
import type HookBus from '../../lib/hookBus.js';
import { FaultLog } from '../../lib/faultLog.js';

import type { ScimUsers } from './users.js';
import type { ScimOptions } from './scim.options.js';
import type { ScimGroups } from './groups.js';
import {
  type BulkRequest,
  type BulkResponse,
  type BulkOperationRequest,
  type BulkOperationResponse,
  type ScimUser,
  type ScimGroup,
  type PatchRequest,
  SCHEMA_BULK_RESPONSE,
} from './types.js';
import {
  kindOf,
  scimErrorFromException,
  scimInvalidValue,
  writeScimErrorFromException,
} from './errors.js';

export interface ScimBulkOptions {
  options: ScimOptions;
  logger: winston.Logger;
  users: ScimUsers;
  groups: ScimGroups;
  scimPrefix: string;
  hookBus: HookBus;
}

const BULK_REF_RE = /^bulkId:([A-Za-z0-9_-]+)$/;
/** Deeper than any resource nests; the walk is recursive */
const MAX_DATA_DEPTH = 64;

export class ScimBulk {
  private readonly options: ScimOptions;
  private readonly logger: winston.Logger;
  private readonly users: ScimUsers;
  private readonly groups: ScimGroups;
  private readonly scimPrefix: string;
  private readonly hookBus: HookBus;

  constructor(opts: ScimBulkOptions) {
    this.options = opts.options;
    this.logger = opts.logger;
    this.users = opts.users;
    this.groups = opts.groups;
    this.scimPrefix = opts.scimPrefix;
    this.hookBus = opts.hookBus;
  }

  async execute(req: DmRequest, body: BulkRequest): Promise<BulkResponse> {
    const maxOps = this.options.scim_bulk_max_operations;
    if (!body.Operations || !Array.isArray(body.Operations)) {
      throw scimInvalidValue('Missing Operations array');
    }
    if (body.Operations.length > maxOps) {
      throw scimInvalidValue(
        `Too many operations: ${body.Operations.length} (max ${maxOps})`
      );
    }

    const refs = new Map<string, { id: string; type: 'User' | 'Group' }>();
    const responses: BulkOperationResponse[] = [];
    let errorCount = 0;
    const failOnErrors = body.failOnErrors ?? 0;

    const faults = new FaultLog(this.logger, 'SCIM /Bulk');

    for (const op of body.Operations) {
      if (failOnErrors > 0 && errorCount >= failOnErrors) {
        break;
      }
      const response = await this.executeOne(req, op, refs, faults);
      responses.push(response);
      if (parseInt(response.status, 10) >= 400) errorCount++;
    }

    faults.end();

    const bulkResp: BulkResponse = {
      schemas: [SCHEMA_BULK_RESPONSE],
      Operations: responses,
    };
    this.hookBus.notify('scimbulkdone', bulkResp);
    return bulkResp;
  }

  private async executeOne(
    req: DmRequest,
    op: BulkOperationRequest,
    refs: Map<string, { id: string; type: 'User' | 'Group' }>,
    faults: FaultLog
  ): Promise<BulkOperationResponse> {
    const shaped = !!op && typeof op === 'object' && !Array.isArray(op);
    const base: BulkOperationResponse = {
      method: shaped ? op.method : undefined,
      bulkId: shaped ? op.bulkId : undefined,
      status: '200',
    };
    try {
      if (!shaped)
        throw scimInvalidValue(
          `Each operation must be an object, got ${kindOf(op)}`
        );
      if (typeof op.method !== 'string' || typeof op.path !== 'string') {
        throw scimInvalidValue('method and path are required, as strings');
      }
      if (
        op.method !== 'DELETE' &&
        (!op.data || typeof op.data !== 'object' || Array.isArray(op.data))
      )
        throw scimInvalidValue(
          `data must be an object, got ${kindOf(op.data)}`
        );
      // Resolve bulkId references inside data
      if (op.data && typeof op.data === 'object') {
        this.resolveRefs(op.data as Record<string, unknown>, refs);
      }

      const pathParts = op.path.replace(/^\//, '').split('/');
      const resource = pathParts[0];
      const maybeId = pathParts[1];
      // A single-resource path is `/Users`, `/Users/:id`, `/Groups` or
      // `/Groups/:id` — nothing deeper. A path with further segments is
      // dispatched on its id alone while the rest is dropped, so the operation
      // the route check is shown would not be the one that ran: refuse it, as
      // a direct request to such a path is refused.
      if (
        (resource !== 'Users' && resource !== 'Groups') ||
        pathParts.length > 2 ||
        (pathParts.length === 2 && !maybeId)
      ) {
        throw scimInvalidValue(`Unsupported bulk path '${op.path}'`);
      }
      const isUser = resource === 'Users';

      // Resolve ID from bulkId if provided
      let targetId = maybeId;
      if (targetId && BULK_REF_RE.test(targetId)) {
        const m = BULK_REF_RE.exec(targetId)!;
        const ref = refs.get(m[1]);
        if (!ref) throw scimInvalidValue(`Unknown bulkId reference '${m[1]}'`);
        targetId = ref.id;
      }

      // Judge the inner operation as its own request: the envelope passed the
      // route check once, for its own method and path, so without this a
      // caller allowed to POST /Bulk could carry operations it may not make
      // directly. Subscribers refuse by throwing, caught below as this
      // operation's error.
      await this.hookBus.chain('scimbulkoperation', [
        op.method,
        `${this.scimPrefix}/${resource}${targetId ? `/${targetId}` : ''}`,
        req,
      ]);

      switch (op.method) {
        case 'POST': {
          if (targetId) throw scimInvalidValue('POST must not include an id');
          const created = isUser
            ? await this.users.create(req, op.data as ScimUser)
            : await this.groups.create(req, op.data as ScimGroup);
          base.status = '201';
          base.location = this.buildLocation(resource, created.id!, req);
          base.version = created.meta?.version || undefined;
          if (op.bulkId) {
            refs.set(op.bulkId, {
              id: created.id!,
              type: isUser ? 'User' : 'Group',
            });
          }
          return base;
        }
        case 'PUT': {
          if (!targetId) throw scimInvalidValue('PUT requires an id');
          const replaced = isUser
            ? await this.users.replace(req, targetId, op.data as ScimUser)
            : await this.groups.replace(req, targetId, op.data as ScimGroup);
          base.status = '200';
          base.location = this.buildLocation(resource, replaced.id!, req);
          return base;
        }
        case 'PATCH': {
          if (!targetId) throw scimInvalidValue('PATCH requires an id');
          const patched = isUser
            ? await this.users.patch(req, targetId, op.data as PatchRequest)
            : await this.groups.patch(req, targetId, op.data as PatchRequest);
          base.status = '200';
          base.location = this.buildLocation(resource, patched.id!, req);
          return base;
        }
        case 'DELETE': {
          if (!targetId) throw scimInvalidValue('DELETE requires an id');
          if (isUser) {
            await this.users.delete(req, targetId);
          } else {
            await this.groups.delete(req, targetId);
          }
          base.status = '204';
          return base;
        }
        default:
          throw scimInvalidValue(`Unsupported method '${String(op.method)}'`);
      }
    } catch (err) {
      // The same translation the single-resource routes apply. Reading only
      // `ScimError` here meant a directory refusal came back as 500 with its
      // raw message, naming the branch DN behind it, which every other route
      // keeps from the client.
      const body = scimErrorFromException(err, 500, (message, error) =>
        faults.log(message, error)
      );
      base.status = body.status;
      base.response = body;
      return base;
    }
  }

  private resolveRefs(
    obj: Record<string, unknown>,
    refs: Map<string, { id: string; type: 'User' | 'Group' }>,
    depth = 0
  ): void {
    if (depth > MAX_DATA_DEPTH)
      throw scimInvalidValue('Operation data nested too deeply');
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string') {
        const m = BULK_REF_RE.exec(v);
        if (m) {
          const ref = refs.get(m[1]);
          if (ref) obj[k] = ref.id;
        }
        continue;
      }
      if (Array.isArray(v)) {
        const arr = v as unknown[];
        for (let i = 0; i < arr.length; i++) {
          const item = arr[i];
          if (typeof item === 'string') {
            const m = BULK_REF_RE.exec(item);
            if (m) {
              const ref = refs.get(m[1]);
              if (ref) arr[i] = ref.id;
            }
          } else if (item && typeof item === 'object') {
            this.resolveRefs(item as Record<string, unknown>, refs, depth + 1);
          }
        }
        continue;
      }
      if (v && typeof v === 'object') {
        this.resolveRefs(v as Record<string, unknown>, refs, depth + 1);
      }
    }
  }

  private buildLocation(
    resource: 'Users' | 'Groups',
    id: string,
    req?: DmRequest
  ): string {
    const fromConfig = this.options.scim_base_url;
    const baseUrl = fromConfig
      ? fromConfig.replace(/\/$/, '')
      : req?.protocol && req.get
        ? `${req.protocol}://${String(req.get('host') || '')}`
        : '';
    return `${baseUrl}${this.scimPrefix}/${resource}/${encodeURIComponent(id)}`;
  }
}

// Helper for consumers that want to serialize an error via bulk-style
export { writeScimErrorFromException };
