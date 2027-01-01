/**
 * Ambient declaration for `lasso.js`, an optional dependency: its install
 * fails, and npm leaves it out, where the system Lasso library is missing.
 * `tsc` must pass there too.
 *
 * It takes precedence over the types of the installed package, and declares
 * only what src/plugins/auth/saml.ts uses.
 */
declare module 'lasso.js' {
  export interface MessageResult {
    responseUrl: string;
    responseBody?: string;
  }
  export interface SamlAttribute {
    name: string;
    friendlyName?: string;
    values: string[];
  }
  export class Server {
    static fromBuffers(
      metadata: string,
      privateKey: string,
      certificate: string
    ): Server;
    /** Since 0.5.0, RSA-SHA256 by default */
    signatureMethod?: number;
    addProviderFromBuffer(providerId: string, metadata: string): void;
  }
  export class Session {
    static fromDump(dump: string): Session;
    dump(): string | null;
    getAssertions(providerId: string): string[];
  }
  export class Login {
    constructor(server: Server, dump?: string);
    get session(): Session | null;
    readonly nameId: string | null;
    readonly nameIdFormat: string | null;
    readonly sessionIndex: string | null;
    readonly attributes: SamlAttribute[];
    relayState: string | null;
    initAuthnRequest(providerId?: string, method?: number): void;
    setAuthnRequestOptions(options: { nameIdFormat?: string }): void;
    buildAuthnRequestMsg(): MessageResult;
    processResponseMsg(message: string): void;
    acceptSso(): void;
    dump(): string;
  }
  export class Logout {
    constructor(server: Server);
    session: Session | null;
    /** Of the received request, like the indexes */
    readonly nameId: string | null;
    /** Empty when the request ends every session of the NameID */
    readonly sessionIndexes: string[];
    relayState: string | null;
    initRequest(providerId?: string, method?: number): void;
    buildRequestMsg(): MessageResult;
    processRequestMsg(message: string): void;
    validateRequest(): void;
    buildResponseMsg(): MessageResult;
  }
  export const HttpMethod: { readonly REDIRECT: number };
  export function init(): boolean;
}
