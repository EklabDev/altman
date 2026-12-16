import * as vm from 'vm';
import * as nodeCrypto from 'node:crypto';
import * as uuid from 'uuid';
import axios from 'axios';
import { HttpClient } from './httpClient';
import * as jsrsasign from 'jsrsasign';
import * as CryptoJS from 'crypto-js';
import * as _ from 'lodash';
import moment from 'moment';
import { expect } from 'chai';
import { ExecutionLog, TestResult } from '../types';

const momentFn: any = typeof moment === 'function' ? moment : (moment as any)?.default || moment;

export interface ScriptExecutionResult {
  logs: ExecutionLog[];
  testResults: TestResult[];
  mutatedEnvironment: Record<string, any>;
  mutatedCollectionVars: Record<string, any>;
  mutatedLocalVars: Record<string, any>;
  error?: string;
}

export interface SandboxHttpSettings {
  timeoutMs?: number;
  rejectUnauthorizedSsl?: boolean;
  followRedirects?: boolean;
}

export const SCRIPT_TOTAL_TIMEOUT_MS = 30000;
const SYNC_TIMEOUT_MS = 5000;

function buildSendRequestPayload(input: any): { url: string; method: string; headers: Record<string, string>; body?: any } {
  const opts = typeof input === 'string' ? { url: input } : (input || {});
  if (!opts.url) throw new Error('pm.sendRequest: url is required');
  const headers: Record<string, string> = {};
  const h = opts.header ?? opts.headers;
  if (Array.isArray(h)) {
    for (const item of h) if (item && item.key) headers[item.key] = String(item.value);
  } else if (h && typeof h === 'object') {
    for (const [k, v] of Object.entries(h)) headers[k] = String(v);
  }
  let body: any = undefined;
  const b = opts.body;
  if (typeof b === 'string') {
    body = b;
  } else if (b && typeof b === 'object') {
    if (b.mode === 'raw') body = b.raw;
    else if (b.mode === 'urlencoded') {
      const params = new URLSearchParams();
      for (const kv of b.urlencoded || []) params.append(kv.key, String(kv.value));
      body = params.toString();
      if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }
    } else if (b.mode === 'formdata') {
      throw new Error('pm.sendRequest: formdata body mode is not supported');
    } else {
      body = JSON.stringify(b);
    }
  }
  return {
    url: typeof opts.url === 'object' ? (opts.url.raw || String(opts.url)) : String(opts.url),
    method: String(opts.method || 'GET').toUpperCase(),
    headers,
    body
  };
}

export class ScriptSandbox {
  /**
   * Executes a pre-request or test script in an isolated VM context.
   */
  public static async runScript(options: {
    scriptContent: string;
    stage: 'prerequest' | 'test';
    environmentVars: Record<string, any>;
    collectionVars: Record<string, any>;
    localVars: Record<string, any>;
    httpSettings?: SandboxHttpSettings;
    totalTimeoutMs?: number;
    request?: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
    };
    response?: {
      code: number;
      status: string;
      headers: Record<string, string | string[]>;
      body: string;
      responseTime: number;
    };
  }): Promise<ScriptExecutionResult> {
    const logs: ExecutionLog[] = [];
    const testResults: TestResult[] = [];

    const envCopy = { ...options.environmentVars };
    const collCopy = { ...options.collectionVars };
    const localCopy = { ...options.localVars };

    const captureLog = (level: 'log' | 'info' | 'warn' | 'error', args: any[]) => {
      const formatted = args
        .map(a => (typeof a === 'object' ? JSON.stringify(a, null, 2) : String(a)))
        .join(' ');
      logs.push({
        level,
        message: formatted,
        timestamp: Date.now()
      });
    };

    // Async tracking: pending promises + timers so the script can fully settle
    const pending = new Set<Promise<any>>();
    const track = (p: Promise<any>) => {
      pending.add(p);
      p.then(() => pending.delete(p), () => pending.delete(p));
    };
    const timeouts = new Set<NodeJS.Timeout>();
    const intervals = new Set<NodeJS.Timeout>();
    const safeCall = (fn: any, args: any[]) => {
      try {
        const r = fn(...args);
        if (r && typeof r.then === 'function') {
          r.then(undefined, (e: any) => captureLog('error', [`Unhandled rejection in timer: ${e?.message || e}`]));
        }
      } catch (e: any) {
        captureLog('error', [`Error in timer callback: ${e?.message || e}`]);
      }
    };
    const sbSetTimeout = (fn: any, ms?: number, ...args: any[]) => {
      const t: NodeJS.Timeout = setTimeout(() => { timeouts.delete(t); safeCall(fn, args); }, ms);
      timeouts.add(t);
      return t;
    };
    const sbClearTimeout = (t: any) => { timeouts.delete(t); clearTimeout(t); };
    const sbSetInterval = (fn: any, ms?: number, ...args: any[]) => {
      const t: NodeJS.Timeout = setInterval(() => safeCall(fn, args), ms);
      intervals.add(t);
      return t;
    };
    const sbClearInterval = (t: any) => { intervals.delete(t); clearInterval(t); };
    const cleanup = () => {
      timeouts.forEach(t => clearTimeout(t));
      intervals.forEach(t => clearInterval(t));
      timeouts.clear();
      intervals.clear();
    };

    // Build Postman-compatible pm object
    const pm: any = {
      environment: {
        get: (key: string) => envCopy[key],
        set: (key: string, value: any) => {
          envCopy[key] = value;
        },
        unset: (key: string) => {
          delete envCopy[key];
        },
        has: (key: string) => Object.prototype.hasOwnProperty.call(envCopy, key),
        toObject: () => ({ ...envCopy })
      },
      collectionVariables: {
        get: (key: string) => collCopy[key],
        set: (key: string, value: any) => {
          collCopy[key] = value;
        },
        has: (key: string) => Object.prototype.hasOwnProperty.call(collCopy, key),
        toObject: () => ({ ...collCopy })
      },
      variables: {
        get: (key: string) => {
          if (Object.prototype.hasOwnProperty.call(localCopy, key)) return localCopy[key];
          if (Object.prototype.hasOwnProperty.call(envCopy, key)) return envCopy[key];
          if (Object.prototype.hasOwnProperty.call(collCopy, key)) return collCopy[key];
          return undefined;
        },
        set: (key: string, value: any) => {
          localCopy[key] = value;
        }
      },
      expect: expect,
      test: (name: string, fn: () => any) => {
        const record = (err?: any) => {
          if (err === undefined) testResults.push({ name, passed: true });
          else testResults.push({ name, passed: false, error: err?.message || String(err) });
        };
        try {
          const r = fn();
          if (r && typeof r.then === 'function') {
            track(Promise.resolve(r).then(() => record(), (e: any) => record(e ?? new Error('rejected'))));
          } else {
            record();
          }
        } catch (err: any) {
          record(err ?? new Error('failed'));
        }
      },
      sendRequest: (input: any, callback?: (err: any, res: any) => void) => {
        const run = async () => {
          const payload = buildSendRequestPayload(input);
          const hs = options.httpSettings || {};
          const res = await HttpClient.send({
            ...payload,
            timeoutMs: hs.timeoutMs,
            rejectUnauthorizedSsl: hs.rejectUnauthorizedSsl,
            followRedirects: hs.followRedirects
          });
          captureLog('info', [`[sendRequest] ${payload.method} ${payload.url} -> ${res.statusCode}`]);
          if (res.statusCode === 0) {
            throw new Error(res.body.replace(/^Error sending request: /, ''));
          }
          return {
            code: res.statusCode,
            status: res.statusText,
            responseTime: res.timeMs,
            headers: {
              get: (name: string) => {
                const lc = name.toLowerCase();
                const k = Object.keys(res.headers).find(x => x.toLowerCase() === lc);
                return k ? res.headers[k] : undefined;
              }
            },
            text: () => res.body,
            json: () => JSON.parse(res.body)
          };
        };
        const p = run();
        if (typeof callback === 'function') {
          track(p.then(
            r => { callback(null, r); },
            e => { callback(e, null); }
          ).catch((e: any) => captureLog('error', [`Error in sendRequest callback: ${e?.message || e}`])));
          return undefined;
        }
        track(p.catch(() => undefined));
        return p;
      }
    };

    if (options.request) {
      pm.request = {
        url: options.request.url,
        method: options.request.method,
        headers: {
          get: (name: string) => {
            const lc = name.toLowerCase();
            const foundKey = Object.keys(options.request!.headers).find(k => k.toLowerCase() === lc);
            return foundKey ? options.request!.headers[foundKey] : undefined;
          },
          add: (item: { key: string; value: string }) => {
            options.request!.headers[item.key] = item.value;
          },
          upsert: (item: { key: string; value: string }) => {
            options.request!.headers[item.key] = item.value;
          },
          remove: (key: string) => {
            const lc = key.toLowerCase();
            for (const k of Object.keys(options.request!.headers)) {
              if (k.toLowerCase() === lc) {
                delete options.request!.headers[k];
              }
            }
          }
        },
        body: options.request.body
      };
    }

    if (options.response) {
      pm.response = {
        code: options.response.code,
        status: options.response.status,
        responseTime: options.response.responseTime,
        headers: {
          get: (name: string) => {
            const lc = name.toLowerCase();
            const foundKey = Object.keys(options.response!.headers).find(k => k.toLowerCase() === lc);
            return foundKey ? options.response!.headers[foundKey] : undefined;
          }
        },
        text: () => options.response!.body,
        json: () => {
          try {
            return JSON.parse(options.response!.body);
          } catch (e) {
            throw new Error('Response body is not valid JSON');
          }
        }
      };
    }

    // Sandbox context with lodash, moment, Math, jsrsasign, CryptoJS, and pm object
    const sandboxContext: Record<string, any> = {
      pm,
      postman: pm,
      console: {
        log: (...args: any[]) => captureLog('log', args),
        info: (...args: any[]) => captureLog('info', args),
        warn: (...args: any[]) => captureLog('warn', args),
        error: (...args: any[]) => captureLog('error', args)
      },
      _,
      lodash: _,
      moment: momentFn,
      Math,
      Date,
      JSON,
      parseInt,
      parseFloat,
      encodeURIComponent,
      decodeURIComponent,
      encodeURI,
      decodeURI,
      isNaN,
      isFinite,
      jsrsasign,
      KJUR: (jsrsasign as any).KJUR,
      KEYUTIL: (jsrsasign as any).KEYUTIL,
      hextob64: (jsrsasign as any).hextob64,
      b64tohex: (jsrsasign as any).b64tohex,
      hextorstr: (jsrsasign as any).hextorstr,
      rstrtohex: (jsrsasign as any).rstrtohex,
      CryptoJS,
      expect,
      Buffer,
      btoa: (str: string) => Buffer.from(str, 'binary').toString('base64'),
      atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
      setTimeout: sbSetTimeout,
      clearTimeout: sbClearTimeout,
      setInterval: sbSetInterval,
      clearInterval: sbClearInterval,
      Promise,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      structuredClone,
      uuid,
      crypto: nodeCrypto,
      axios,
      process: undefined,
      require: (rawName: string) => {
        const modName = rawName.replace(/^node:/, '');
        if (modName === 'crypto') return nodeCrypto;
        if (modName === 'uuid') return uuid;
        if (modName === 'axios') return axios;
        if (modName === 'lodash' || modName === '_') return _;
        if (modName === 'moment') return momentFn;
        if (modName === 'jsrsasign') return jsrsasign;
        if (modName === 'crypto-js') return CryptoJS;
        if (modName === 'chai') return { expect };
        throw new Error(`Module '${modName}' is not available in Altman offline sandbox.`);
      }
    };
    pm.require = sandboxContext.require;

    const totalTimeout = options.totalTimeoutMs ?? SCRIPT_TOTAL_TIMEOUT_MS;
    let overallTimer: NodeJS.Timeout | undefined;
    const result = (error?: string): ScriptExecutionResult => ({
      logs,
      testResults,
      mutatedEnvironment: envCopy,
      mutatedCollectionVars: collCopy,
      mutatedLocalVars: localCopy,
      ...(error ? { error } : {})
    });

    try {
      const vmContext = vm.createContext(sandboxContext);
      const wrapped = `(async () => {\n${options.scriptContent}\n})()`;
      const script = new vm.Script(wrapped, { filename: `${options.stage}-script.js` });

      const execution = (async () => {
        await script.runInContext(vmContext, { timeout: SYNC_TIMEOUT_MS });
        // Wait for outstanding requests, async tests and one-shot timers
        while (pending.size > 0 || timeouts.size > 0) {
          if (pending.size > 0) await Promise.allSettled([...pending]);
          else await new Promise(r => setTimeout(r, 5));
        }
      })();
      const timeoutPromise = new Promise<never>((_, reject) => {
        overallTimer = setTimeout(
          () => reject(new Error(`Script timed out after ${totalTimeout}ms`)),
          totalTimeout
        );
      });
      await Promise.race([execution, timeoutPromise]);
      return result();
    } catch (err: any) {
      const message = err?.message || String(err);
      logs.push({
        level: 'error',
        message: `Script execution error: ${message}`,
        timestamp: Date.now()
      });
      return result(message);
    } finally {
      if (overallTimer) clearTimeout(overallTimer);
      cleanup();
    }
  }
}
