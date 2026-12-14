// @xcard/sdk. Phase 2 fills this in: company, agent and merchant clients.
export { NAMESPACES, type Namespace } from "@xcard/core";

export const DEFAULT_API_URL = "https://api.x-card.dev";

export interface XCardOptions {
  /** An org API key (company) or an agent token (x4c_…). */
  token?: string;
  /** Defaults to https://api.x-card.dev. */
  apiUrl?: string;
}

export class XCard {
  readonly apiUrl: string;
  readonly #token?: string;
  constructor(opts: XCardOptions = {}) {
    this.apiUrl = (opts.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
    this.#token = opts.token;
  }
  get authenticated(): boolean {
    return Boolean(this.#token);
  }
}
