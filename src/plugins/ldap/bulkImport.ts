/**
 * LDAP Bulk Import Plugin
 * Provides CSV-based bulk import for LDAP resources based on JSON schemas
 * @author LDAP-Rest Team
 */

import type {
  Express,
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from 'express';
import type { SearchResult } from 'ldapts';
import multer from 'multer';
import { parse as csvParse } from 'csv-parse/sync';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import {
  assertClientMaySet,
  declaredStates,
  type Schema,
  type SchemaAttribute,
} from '../../config/schema.js';
import type { AttributesList, AttributeValue } from '../../lib/ldapActions.js';
import {
  badRequest,
  messageOf,
  payloadTooLarge,
  serverError,
  serverErrorBody,
} from '../../lib/expressFormatedResponses.js';
import {
  AUTHZ_REFUSED,
  BadRequestError,
  HttpError,
  errorBody,
  isAuthzRefusal,
  statusCodeOf,
  type Refusal,
} from '../../lib/errors.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import { FaultLog } from '../../lib/faultLog.js';
import { EntityValidator } from '../../lib/entitySchema/validator.js';
import { loadSchemaFile } from '../../lib/schemaFile.js';
import { escapeDnValue, validateDnValue } from '../../lib/utils.js';

/** One column of an import, as both schema formats spell it. */
interface SchemaProperty {
  type?: string;
  fixed?: boolean;
  default?: AttributeValue;
  const?: AttributeValue;
  required?: boolean;
  /** Computed by the server or a plugin: demanded of the entry, not of a row */
  generated?: boolean;
  /** Derived from another attribute: refused in input, never written */
  readOnly?: boolean;
  role?: string | string[];
}

/**
 * A schema file, in either format a deployment has: the flat import one
 * (`base`, `mainAttribute`, `properties`), and the entity one
 * `--ldap-flat-schema` reads (`entity.base`, `entity.mainAttribute`,
 * `attributes`), so that one file can serve both plugins.
 */
interface SchemaFile {
  base?: string;
  mainAttribute?: string;
  properties?: Record<string, SchemaProperty>;
  entity?: { base?: string; mainAttribute?: string };
  strict?: boolean;
  attributes?: Record<string, SchemaProperty>;
}

/** A schema as the import uses it, whatever format its file was written in. */
interface BulkImportSchema {
  base: string;
  mainAttribute: string;
  properties: Record<
    string,
    Omit<SchemaProperty, 'role'> & { role?: string[] }
  >;
  /** The same file as an entity schema, for the validator */
  entity: Schema;
}

/**
 * Read the schema of an import, whatever format its file uses.
 *
 * The base is mandatory: `--ldap-base` sits at the directory root, where no
 * entity declares the rules that guard the entry (mail domains, uniqueness,
 * the organization link), so a row falling back to it would be written
 * outside every check.
 *
 * The file is also kept as the entity schema a route serving it applies:
 * `strict` and `attributes`. The flat import format declares fewer fields
 * under `properties` and names no `strict`, so its rows are not refused as
 * undeclared.
 *
 * @param raw schema file as parsed
 * @param file path it was read from, for the message
 * @returns the schema, with roles as lists
 * @throws Error when the file names no base
 */
export function readBulkImportSchema(
  raw: SchemaFile,
  file: string
): BulkImportSchema {
  const base = raw.base || raw.entity?.base;
  if (!base)
    throw new Error(`${file} names no base: set "base" or "entity.base"`);

  const properties = Object.create(null) as BulkImportSchema['properties'];
  const declared: Record<string, SchemaProperty> =
    raw.properties || raw.attributes || {};
  for (const [name, def] of Object.entries(declared)) {
    const { role, ...rest } = def;
    properties[name] = {
      ...rest,
      ...(role === undefined
        ? {}
        : { role: Array.isArray(role) ? role : [role] }),
    };
  }

  return {
    base,
    mainAttribute: raw.mainAttribute || raw.entity?.mainAttribute || 'cn',
    properties,
    entity: {
      strict: raw.strict === true,
      attributes: (raw.attributes ?? raw.properties ?? {}) as unknown as Record<
        string,
        SchemaAttribute
      >,
    },
  };
}

/**
 * A CSV column name: an LDAP attribute description (RFC 4512 section 2.5), a
 * `descr` or a `numericoid`, optionally followed by options (`cn;lang-fr`).
 * Syntax only: an unknown attribute passes and fails on the directory side.
 *
 * Each column is copied onto the entry as a property of that name, so a name
 * like `__proto__` would not become an attribute: it would invoke the setter
 * and replace the entry's prototype. csv-parse 7 hands such a header over as
 * an ordinary key (6.x dropped it); a value under any name that is not an
 * attribute name fails its line instead of reaching the entry.
 */
const CSV_COLUMN_NAME =
  /^([A-Za-z][A-Za-z0-9-]*|\d+(\.\d+)+)(;[A-Za-z0-9-]+)*$/;

interface BulkImportResource {
  name: string;
  schema: BulkImportSchema;
  base: string;
  mainAttribute: string;
}

interface BulkImportResult {
  success: boolean;
  total: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  errors: Array<
    {
      line: number;
      identifier?: string;
      error: string;
    } & Partial<Refusal>
  >;
  details: {
    duration: string;
    linesProcessed: number;
  };
}

/**
 * Shared OpenAPI schemas surfaced by this plugin. Picked up by
 * scripts/generate-openapi.ts and merged into `components.schemas`.
 *
 * @openapi-component
 * BulkImportResult:
 *   type: object
 *   description: Summary returned after a bulk import operation.
 *   required: [success, total, created, updated, skipped, failed, errors, details]
 *   properties:
 *     success:
 *       type: boolean
 *       description: True when no fatal error aborted the import early.
 *     total:
 *       type: integer
 *       description: Total number of CSV data rows (excluding header).
 *       example: 42
 *     created:
 *       type: integer
 *       description: Entries successfully created (or that would be, in a dry run).
 *       example: 38
 *     updated:
 *       type: integer
 *       description: Existing entries updated (or that would be, in a dry run).
 *       example: 2
 *     skipped:
 *       type: integer
 *       description: Existing entries skipped because `updateExisting` was false.
 *       example: 1
 *     failed:
 *       type: integer
 *       description: Rows that caused an error.
 *       example: 1
 *     errors:
 *       type: array
 *       items:
 *         type: object
 *         required: [line, error]
 *         properties:
 *           line:
 *             type: integer
 *             description: 1-based CSV line number (2 = first data row).
 *           identifier:
 *             type: string
 *             description: Value of the main attribute for the failing row (if known).
 *           error:
 *             type: string
 *             description: Error message.
 *           code:
 *             type: string
 *             description: |
 *               `unique`, `mailDomain`, `readOnly`, `generated` or
 *               `invalidState`, with `attribute`, `value` and `domains`, as
 *               in the `Error` answer of a single write; `forbidden` when the
 *               caller may not write the row.
 *           attribute: { type: string }
 *           value: { type: string }
 *           trashId: { type: string }
 *           domains:
 *             type: array
 *             items: { type: string }
 *       example:
 *         - line: 5
 *           identifier: bob
 *           error: 'Missing required attribute: mail'
 *     details:
 *       type: object
 *       required: [duration, linesProcessed]
 *       properties:
 *         duration:
 *           type: string
 *           description: Wall-clock time for the import (e.g. `1.2s`).
 *           example: 1.2s
 *         linesProcessed:
 *           type: integer
 *           description: Total data rows attempted.
 *           example: 42
 */
import { bulkImportOptions, type BulkImportOptions } from './ldap.options.js';

export default class LdapBulkImport extends DmPlugin {
  static optionDefinitions = bulkImportOptions;

  name = 'ldapBulkImport';
  roles: Role[] = ['configurable'] as const;

  private readonly settings: BulkImportOptions;
  private resources: Map<string, BulkImportResource> = new Map();
  private upload: multer.Multer;

  /**
   * The branches the import writes into. An authorization plugin judges an
   * added entry on its link rather than on a flat store it lands in.
   *
   * @returns the distinct resource bases
   */
  bases(): string[] {
    return [...new Set([...this.resources.values()].map(r => r.base))];
  }

  constructor(parent: DM) {
    super(parent);
    this.settings = this.options(bulkImportOptions);

    // Configure multer for file uploads
    const maxFileSize =
      parseInt(this.settings.bulk_import_max_file_size, 10) || 10485760; // 10MB default

    this.upload = multer({
      storage: multer.memoryStorage(),
      // busboy leaves `fields` and `parts` at Infinity unless set, buffering
      // every text part in memory until the request ends; bound them. The
      // handler reads one file and three flags. See the bulk-import page.
      limits: {
        fileSize: maxFileSize,
        files: 1,
        fields: 10,
        fieldSize: 1024,
        fieldNameSize: 100,
        parts: 12,
        headerPairs: 20,
      },
      fileFilter: (
        req: Express.Request,
        file: Express.Multer.File,
        cb: multer.FileFilterCallback
      ) => {
        if (
          file.mimetype === 'text/csv' ||
          file.originalname.endsWith('.csv')
        ) {
          cb(null, true);
        } else {
          cb(new Error('Only CSV files are allowed'));
        }
      },
    });

    // Load schemas configuration
    const schemasConfig = this.settings.bulk_import_schemas;
    if (!schemasConfig) {
      this.logger.warn('No bulk import schemas configured');
      return;
    }

    // Parse schemas config: "users:path/to/schema.json,groups:path/to/schema.json"
    const schemaEntries = schemasConfig.split(',').map(entry => entry.trim());

    for (const entry of schemaEntries) {
      const [resourceName, schemaPath] = entry.split(':').map(s => s.trim());
      if (!resourceName || !schemaPath) {
        this.logger.warn(`Invalid schema entry: ${entry}`);
        continue;
      }

      try {
        const schema = readBulkImportSchema(
          loadSchemaFile<SchemaFile>(schemaPath, { config: this.config }),
          schemaPath
        );

        this.resources.set(resourceName, {
          name: resourceName,
          schema,
          base: schema.base,
          mainAttribute: schema.mainAttribute,
        });

        this.logger.info(
          `Loaded bulk import resource: ${resourceName} from ${schemaPath}`
        );
      } catch (error) {
        this.logger.error(
          `Failed to load schema for ${resourceName}: ${(error as Error).message}`
        );
      }
    }
  }

  api(app: Express): void {
    for (const [resourceName, resource] of this.resources) {
      /**
       * @openapi
       * summary: Download CSV import template
       * description: |
       *   Returns a CSV file with the header row listing all editable columns for
       *   the `{resource}` type. Fixed, calculated, and organization-path columns
       *   are excluded because they are injected automatically during import.
       *
       *   Use this template as the starting point for a bulk import file.
       * responses:
       *   '200':
       *     description: CSV template file.
       *     content:
       *       text/csv:
       *         schema: { type: string }
       *         example: |
       *           cn,sn,givenName,mail,organizationDn
       *   '404':
       *     description: Resource type not found.
       *     content:
       *       application/json:
       *         schema: { $ref: '#/components/schemas/Error' }
       */
      // GET CSV template
      defineRoute(app, {
        method: 'get',
        path: `${this.config.api_prefix}/v1/ldap/bulk-import/${resourceName}/template.csv`,
        json: false,
        handler: ({ req, res }) => this.getTemplate(req, res, resource),
      });

      /**
       * @openapi
       * summary: Bulk import from CSV
       * description: |
       *   Accepts a multipart/form-data upload containing a CSV file and optional
       *   control flags. Each data row is mapped to an LDAP entry using the resource
       *   schema. Multi-valued attributes can be expressed with semicolons
       *   (`val1;val2;val3`). An `organizationDn` column (not listed in the template
       *   header) may be provided to set the organization link and path attributes
       *   automatically.
       *
       *   **Dry-run mode** (`dryRun=true`) validates, judges and counts rows without
       *   writing to LDAP: a row the caller may not write fails as in an import.
       *   `continueOnError` (default `true`) keeps processing subsequent rows
       *   after an individual row fails.
       * requestBody:
       *   required: true
       *   content:
       *     multipart/form-data:
       *       schema:
       *         type: object
       *         required: [file]
       *         properties:
       *           file:
       *             type: string
       *             format: binary
       *             description: CSV file to import (max 10 MB by default).
       *           dryRun:
       *             type: boolean
       *             description: |
       *               When true, validate and count rows without writing to LDAP.
       *           updateExisting:
       *             type: boolean
       *             description: |
       *               When true, existing entries are updated (replace). When false
       *               (default), they are skipped.
       *           continueOnError:
       *             type: boolean
       *             default: true
       *             description: |
       *               Continue processing subsequent rows after a row-level error.
       * responses:
       *   '200':
       *     description: Import result summary.
       *     content:
       *       application/json:
       *         schema: { $ref: '#/components/schemas/BulkImportResult' }
       *         example:
       *           success: true
       *           total: 10
       *           created: 9
       *           updated: 0
       *           skipped: 0
       *           failed: 1
       *           errors:
       *             - line: 7
       *               identifier: charlie
       *               error: 'Missing required attribute: mail'
       *           details:
       *             duration: 0.8s
       *             linesProcessed: 10
       *   '400':
       *     description: |
       *       No file uploaded, a malformed request or, with
       *       `continueOnError=false`, a row refused for what it holds: `error`
       *       says why.
       *     content:
       *       application/json:
       *         schema: { $ref: '#/components/schemas/Error' }
       *   '500':
       *     description: Unexpected server error.
       *     content:
       *       application/json:
       *         schema: { $ref: '#/components/schemas/Error' }
       */
      // POST bulk import
      defineRoute(app, {
        method: 'post',
        path: `${this.config.api_prefix}/v1/ldap/bulk-import/${resourceName}`,
        middleware: this.uploadSingle(),
        handler: async ({ req, res }) => this.bulkImport(req, res, resource),
      });
    }
  }

  /**
   * The upload middleware, with multer's limit errors answered as the client
   * errors they are rather than reaching the server-error handler as 500: a
   * too-large file is `413`, a field, part or name over the limit is `400`.
   */
  private uploadSingle(): RequestHandler {
    const single = this.upload.single('file');
    return (req: Request, res: Response, next: NextFunction): void => {
      single(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError) {
          const message = `Upload rejected: ${err.code}`;
          if (err.code === 'LIMIT_FILE_SIZE') payloadTooLarge(res, message);
          else badRequest(res, message);
          return;
        }
        if (err) return next(err);
        next();
      });
    };
  }

  /**
   * Generate CSV template from schema
   */
  private getTemplate(
    req: Request,
    res: Response,
    resource: BulkImportResource
  ): void {
    const headers = this.getEditableAttributes(resource.schema);
    headers.push('organizationDn'); // Special column for organization link/path

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${resource.name}-template.csv"`
    );
    res.send(headers.join(',') + '\n');
  }

  /**
   * Bulk import from CSV file
   */
  private async bulkImport(
    req: Request & { file?: Express.Multer.File },
    res: Response,
    resource: BulkImportResource
  ): Promise<void> {
    if (!req.file) {
      return badRequest(res, 'No file uploaded');
    }

    const dryRun =
      (req.body as { dryRun?: string }).dryRun === 'true' ||
      (req.body as { dryRun?: boolean }).dryRun === true;
    const updateExisting =
      (req.body as { updateExisting?: string }).updateExisting === 'true' ||
      (req.body as { updateExisting?: boolean }).updateExisting === true;
    const continueOnError =
      (req.body as { continueOnError?: string }).continueOnError !== 'false' &&
      (req.body as { continueOnError?: boolean }).continueOnError !== false;

    const startTime = Date.now();
    const result: BulkImportResult = {
      success: true,
      total: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      errors: [],
      details: {
        duration: '',
        linesProcessed: 0,
      },
    };

    try {
      // Parse CSV
      const csvContent = req.file.buffer.toString('utf-8');
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      const records = csvParse(csvContent, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
      }) as Record<string, string>[];

      result.total = records.length;
      const validator = this.validator(resource);

      const faults = new FaultLog(this.logger, 'Bulk import');

      // Process each record
      for (let i = 0; i < records.length; i++) {
        const line = i + 2; // +2 because of header and 0-based index
        const record = records[i];

        try {
          const { dn, entry, orgDn } = this.buildRecord(
            record,
            resource,
            validator
          );
          // Judged before the directory is read for the row: whether the
          // entry or its organization is there is not for a caller who may
          // not write it. A dry run is judged as the import is.
          await this.authorizeRow(dn, entry, req);
          await this.completeRecord(entry, orgDn, resource);

          // Check if entry exists
          const exists = await this.entryExists(dn);

          if (exists && !updateExisting) {
            result.skipped++;
            continue;
          }
          if (exists) this.refuseStateChange(entry, resource);

          if (dryRun) {
            // The import judges the write itself again: a row let through
            // for a change it turns out not to be is judged as the creation
            // it will be, and the other way round
            if (!exists)
              await this.server.ldap.authorize('ldapaddrequest', [
                dn,
                entry,
                req,
              ]);
            if (exists)
              await this.server.ldap.authorize('ldapmodifyrequest', [
                dn,
                { replace: entry },
                this.opNumber(),
                req,
              ]);
            if (exists) result.updated++;
            else result.created++;
            continue;
          }

          // Create or update entry
          if (exists && updateExisting) {
            await this.server.ldap.modify(
              dn,
              { replace: entry },
              req as Request
            );
            result.updated++;
          } else {
            await this.server.ldap.add(dn, entry, req as Request);
            result.created++;
          }
        } catch (error) {
          result.failed++;
          // As for a single write, the failure of a 5xx is for the logs
          const serverFault =
            !isAuthzRefusal(error) && statusCodeOf(error) >= 500;
          if (serverFault)
            faults.log(messageOf(error), error, `Bulk import line ${line}`);
          result.errors.push({
            line,
            identifier: record[resource.mainAttribute],
            // What the API answers a single write, for a client to explain
            // the row as it explains a form. An authorization refusal names
            // the branch it judged, the organization of an existing entry
            // among them: the row is told the refusal only.
            ...(isAuthzRefusal(error)
              ? errorBody(error, AUTHZ_REFUSED)
              : {
                  error: serverFault
                    ? serverErrorBody(error).message
                    : (error as Error).message,
                  ...(error instanceof HttpError ? error.refusal : undefined),
                }),
          });

          if (!continueOnError) {
            faults.end();
            throw error;
          }
        }
      }

      faults.end();
      result.details.linesProcessed = records.length;
      result.details.duration = `${((Date.now() - startTime) / 1000).toFixed(1)}s`;

      res.json(result);
    } catch (error) {
      return serverError(res, error);
    }
  }

  /**
   * Refuse a row that would change an existing account's state: a row sets
   * the state of the account it creates, as the API's creation does, and a
   * change goes through `/status`, as the API's modification is refused it.
   *
   * @throws naming the state attribute the row carries
   */
  private refuseStateChange(
    entry: AttributesList,
    resource: BulkImportResource
  ): void {
    const status = this.findAttributeByRole(resource.schema, 'accountStatus');
    if (!status) return;
    for (const name of Object.keys(entry)) {
      if (name.split(';')[0].toLowerCase() !== status.toLowerCase()) continue;
      throw new BadRequestError(
        `Attribute "${name}" sets the state of a new account only: an existing account's state changes through /status`
      );
    }
  }

  /**
   * Whether the caller may write a row: create its entry, or change the one
   * it names. Which of the two the row turns into is known only once the
   * directory has been read, so the caller is judged first on both.
   *
   * The creation alone is not enough: judged by attachment, an entry is
   * judged on the organization the row links it to, or on its parent when
   * the row links it to none, while a change is judged on the organization
   * it is attached to. An administrator updating their own accounts from a
   * file naming no organization would be refused.
   *
   * No oracle: the change is judged on the entry as stored, and an entry
   * that is not there is judged on its parent, as a creation without a link
   * is.
   *
   * @throws the refusal of the creation when neither is allowed
   */
  private async authorizeRow(
    dn: string,
    entry: AttributesList,
    req: Request
  ): Promise<void> {
    try {
      await this.server.ldap.authorize('ldapaddrequest', [dn, entry, req]);
    } catch (refusal) {
      if (!isAuthzRefusal(refusal)) throw refusal;
      try {
        await this.server.ldap.authorize('ldapmodifyrequest', [
          dn,
          { replace: entry },
          this.opNumber(),
          req,
        ]);
      } catch {
        throw refusal;
      }
    }
  }

  /**
   * The entity schema of a resource, for the allow-list a strict schema is.
   * Only that: a row may hold several values under an attribute the schema
   * calls single-valued (`a;b`), which is the import's own syntax.
   */
  private validator(resource: BulkImportResource): EntityValidator {
    return new EntityValidator(resource.schema.entity, {
      entryExists: dn => this.entryExists(dn),
      loadedPlugins: this.server.loadedPlugins,
      singularName: resource.name,
    });
  }

  /**
   * Build the entry of a CSV record, reading nothing from the directory: the
   * write it makes is judged on it before anything is looked for.
   */
  private buildRecord(
    csvLine: Record<string, string>,
    resource: BulkImportResource,
    validator: EntityValidator
  ): { dn: string; entry: AttributesList; orgDn?: string } {
    const entry: AttributesList = {};
    const schema = resource.schema;
    const mainAttribute = schema.mainAttribute.toLowerCase();

    // 1. Extract organizationDn
    const orgDn = csvLine.organizationDn;
    delete csvLine.organizationDn;

    // 2. Add fixed fields from schema
    const fixed = new Set<string>();
    for (const [attr, def] of Object.entries(schema.properties || {})) {
      if (def.fixed === true) {
        const value = def.default || def.const;
        if (value !== undefined) {
          entry[attr] = value;
          fixed.add(attr.toLowerCase());
        }
      }
    }

    // 3. Add fields from CSV. Empty cells are skipped whatever their column
    // is called, so a spreadsheet's comment column or a trailing comma still
    // imports; a value under a name the schema does not declare (a strict
    // schema is the allow-list on the API path), under a fixed value written
    // above, or under an attribute the client may not set, fails. The main
    // attribute names the entry, so a row supplies it even when the API
    // derives it from another attribute.
    for (const [attr, value] of Object.entries(csvLine)) {
      if (value && value.trim() !== '') {
        if (!CSV_COLUMN_NAME.test(attr)) {
          throw new BadRequestError(`Invalid column name: ${attr}`);
        }
        validator.assertDeclared([attr]);
        const base = attr.split(';')[0].toLowerCase();
        if (fixed.has(base)) {
          throw new BadRequestError(
            `Attribute "${attr}" is fixed and cannot be imported`
          );
        }
        if (base !== mainAttribute)
          assertClientMaySet(schema.entity, [attr], undefined, csvLine);
        // Support multi-value: "val1;val2;val3"
        entry[attr] = value.includes(';')
          ? value.split(';').map(v => v.trim())
          : value;
      }
    }
    // An account state is written as the schema spells it
    declaredStates(schema.entity, entry);

    // 4. The organization link; the path, read from the organization, waits
    // for completeRecord
    if (orgDn) {
      const linkAttr = this.findAttributeByRole(schema, 'organizationLink');
      if (linkAttr) {
        entry[linkAttr] = orgDn;
      }
    }

    // 5. Build DN
    const mainAttr = resource.mainAttribute;
    const rawMainValue = entry[mainAttr];
    if (!rawMainValue) {
      throw new BadRequestError(`Missing main attribute: ${mainAttr}`);
    }
    // Handle array values by taking the first element
    const mainValue = Array.isArray(rawMainValue)
      ? String(rawMainValue[0])
      : String(rawMainValue);
    try {
      validateDnValue(mainValue, mainAttr);
    } catch (error) {
      // The row's own value is at fault
      throw new BadRequestError(messageOf(error));
    }
    const dn = `${mainAttr}=${escapeDnValue(mainValue)},${resource.base}`;

    return { dn, entry, orgDn };
  }

  /**
   * Complete a record once its write has been judged: the organization path,
   * read from the organization, then the required attributes.
   */
  private async completeRecord(
    entry: AttributesList,
    orgDn: string | undefined,
    resource: BulkImportResource
  ): Promise<void> {
    const schema = resource.schema;
    if (orgDn) {
      const pathAttr = this.findAttributeByRole(schema, 'organizationPath');
      if (pathAttr) {
        const org = await this.fetchOrganization(orgDn);
        const pathValue = org[pathAttr];
        entry[pathAttr] = Array.isArray(pathValue) ? pathValue[0] : pathValue;
      }
    }
    for (const [attr, def] of Object.entries(schema.properties || {})) {
      // A generated value is the server's or a plugin's to fill: the schema
      // demands it of the entry, not of the row.
      if (def.required === true && def.generated !== true && !entry[attr]) {
        throw new BadRequestError(`Missing required attribute: ${attr}`);
      }
    }
  }

  /**
   * Get editable attributes from schema (exclude fixed and calculated)
   */
  private getEditableAttributes(schema: BulkImportSchema): string[] {
    const attrs: string[] = [];
    for (const [name, def] of Object.entries(schema.properties || {})) {
      // Exclude fixed
      if (def.fixed === true) continue;

      // Exclude what the directory or the plugins own: membership is driven
      // from the group side, and a fixed or generated value is not a column.
      // The main attribute stays: a row names its entry with it. So does the
      // account state, which a row may set to one of its declared states,
      // an empty cell leaving the server's default.
      if (def.readOnly === true) continue;
      if (
        def.generated === true &&
        name !== schema.mainAttribute &&
        !def.role?.includes('accountStatus')
      )
        continue;

      // Exclude organizationLink and organizationPath (calculated auto)
      if (def.role?.includes('organizationLink')) continue;
      if (def.role?.includes('organizationPath')) continue;

      attrs.push(name);
    }
    return attrs;
  }

  /**
   * Find attribute by role in schema
   */
  private findAttributeByRole(
    schema: BulkImportSchema,
    role: string
  ): string | null {
    for (const [name, def] of Object.entries(schema.properties || {})) {
      if (def.role?.includes(role)) {
        return name;
      }
    }
    return null;
  }

  /**
   * Fetch organization to get its path
   */
  private async fetchOrganization(dn: string): Promise<AttributesList> {
    // As the server: the path a row is given is its organization's; the row's write is judged as the caller
    let result;
    try {
      result = await this.server.ldap.system.search(
        { paged: false, scope: 'base' },
        dn
      );
    } catch (error) {
      // noSuchObject, invalidDNSyntax: the row names no organization
      const code = extractLdapCode(error);
      if (code !== 32 && code !== 34) throw error;
      throw new BadRequestError(`Organization not found: ${dn}`);
    }

    if ((result as SearchResult).searchEntries.length === 0) {
      throw new BadRequestError(`Organization not found: ${dn}`);
    }

    return (result as SearchResult).searchEntries[0];
  }

  /**
   * Check if entry exists
   */
  private async entryExists(dn: string): Promise<boolean> {
    try {
      // As the server: whether a row creates or updates is the directory's; the write is judged as the caller
      const result = await this.server.ldap.system.search(
        { paged: false, scope: 'base' },
        dn
      );
      return (result as SearchResult).searchEntries.length > 0;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (e) {
      return false;
    }
  }

  /**
   * Provide configuration for config API
   */
  getConfigApiData(): Record<string, unknown> {
    const apiPrefix = this.config.api_prefix || '/api';
    const resources: Array<{
      name: string;
      mainAttribute: string;
      base: string;
      maxFileSize: number;
      batchSize: number;
      endpoints: {
        template: string;
        import: string;
      };
    }> = [];

    this.resources.forEach((resource, resourceName) => {
      resources.push({
        name: resourceName,
        mainAttribute: resource.mainAttribute,
        base: resource.base,
        maxFileSize:
          parseInt(this.settings.bulk_import_max_file_size, 10) || 10485760,
        batchSize: parseInt(this.settings.bulk_import_batch_size, 10) || 100,
        endpoints: {
          template: `${apiPrefix}/v1/ldap/bulk-import/${resourceName}/template.csv`,
          import: `${apiPrefix}/v1/ldap/bulk-import/${resourceName}`,
        },
      });
    });

    return {
      enabled: true,
      resources,
    };
  }
}
