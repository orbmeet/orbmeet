import { Errors } from "@/lib/app-errors";

const BUFFER_COPY_MAX_BYTES = 8 * 1024 * 1024;
const PROMOTE_MAX_ATTEMPTS = 3;
const PROMOTE_RETRY_DELAYS_MS = [150, 400] as const;

function isRetryableR2Error(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message;
  return /\b10001\b/.test(msg)
    || /internal error/i.test(msg)
    || /please try again/i.test(msg)
    || /service unavailable/i.test(msg)
    || /network connection lost/i.test(msg);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Writes `body` to R2 with bounded retry on transient R2 internal errors
 * (such as error 10001). Callers must provide replayable bytes (`ArrayBuffer`
 * or `ArrayBufferView`) or a factory that yields a fresh body on retry.
 */
async function putR2ObjectWithRetry(
  bucket: R2Bucket,
  key: string,
  bodyFactory: () => Promise<ArrayBuffer | ArrayBufferView | ReadableStream | null>,
  options: R2PutOptions,
): Promise<R2Object | null> {
  let lastError: unknown;
  for (let attempt = 0; attempt < PROMOTE_MAX_ATTEMPTS; attempt += 1) {
    try {
      const body = await bodyFactory();
      if (body === null) return null;
      return await bucket.put(key, body, options);
    } catch (error) {
      lastError = error;
      if (!isRetryableR2Error(error) || attempt === PROMOTE_MAX_ATTEMPTS - 1) {
        throw error;
      }
      await sleep(PROMOTE_RETRY_DELAYS_MS[attempt] ?? 400);
    }
  }
  throw lastError;
}

/**
 * Promote exactly one staging generation to an immutable final key.
 *
 * Final keys are never overwritten or deleted by a request so an ambiguous
 * database commit remains recoverable. Uses an in-memory buffer for objects up
 * to 8 MiB and a `FixedLengthStream` for larger objects so R2 always receives a
 * known content-length (avoiding workerd stream-pipe stalls and 10001 errors),
 * with bounded retry on transient R2 internal errors.
 */
export async function promoteImmutableUpload(
  bucket: R2Bucket,
  input: {
    stagingKey: string;
    finalKey: string;
    mimeType: string;
    owner: string;
    expectedSize?: number;
    maxSize: number;
    signature?: readonly number[];
    headerValidation?: {
      length: number;
      validate: (bytes: Uint8Array) => boolean;
    };
    /**
     * Runs after the exact source generation has been inspected and before it
     * is copied. Callers use this to commit quota/reservation state against
     * R2's authoritative object size. It must be idempotent because a retry
     * may find an already-promoted final object.
     */
    beforePromote?: (object: R2Object) => void | Promise<void>;
  },
): Promise<R2Object> {
  const validateFinal = (object: R2Object | null): R2Object => {
    if (!object || object.customMetadata?.uploadOwner !== input.owner) {
      throw Errors.CONFLICT("Upload finalization belongs to another request");
    }
    if (
      object.size > input.maxSize
      || (input.expectedSize !== undefined && object.size !== input.expectedSize)
    ) {
      throw Errors.VALIDATION("Upload size does not match its reservation");
    }
    return object;
  };

  const existing = await bucket.head(input.finalKey);
  if (existing) {
    const validated = validateFinal(existing);
    await input.beforePromote?.(validated);
    return validated;
  }

  const header = await bucket.get(input.stagingKey, {
    range: {
      offset: 0,
      length: input.headerValidation?.length ?? input.signature?.length ?? 1,
    },
  });
  if (!header) throw Errors.NOT_FOUND("Uploaded file");
  if (
    header.size > input.maxSize
    || (input.expectedSize !== undefined && header.size !== input.expectedSize)
  ) {
    throw Errors.VALIDATION("Upload size does not match its reservation");
  }
  const bytes = new Uint8Array(await header.arrayBuffer());
  if (
    input.signature
    && (bytes.length !== input.signature.length
      || !input.signature.every((byte, index) => bytes[index] === byte))
  ) {
    throw Errors.VALIDATION("Uploaded file has an invalid signature");
  }
  if (input.headerValidation && !input.headerValidation.validate(bytes)) {
    throw Errors.VALIDATION("Uploaded file has an invalid signature");
  }

  await input.beforePromote?.(header);

  const putOptions: R2PutOptions = {
    onlyIf: new Headers({ "If-None-Match": "*" }),
    httpMetadata: { contentType: input.mimeType },
    customMetadata: { uploadOwner: input.owner, sourceEtag: header.etag },
  };

  // Buffer small/medium objects once so retries don't re-read from R2 and `put`
  // receives an exact-length ArrayBuffer rather than an unsized R2ObjectBody stream.
  if (header.size <= BUFFER_COPY_MAX_BYTES) {
    const source = await bucket.get(input.stagingKey, { onlyIf: { etagMatches: header.etag } });
    if (!source || !("arrayBuffer" in source)) {
      throw Errors.CONFLICT("Uploaded file changed; retry finalization");
    }
    const payload = await source.arrayBuffer();
    if (payload.byteLength !== header.size) {
      throw Errors.CONFLICT("Uploaded file changed; retry finalization");
    }
    const created = await putImmutableR2ObjectWithRetry(
      bucket,
      input.finalKey,
      async () => payload,
      {
        contentType: input.mimeType,
        owner: input.owner,
        customMetadata: { sourceEtag: header.etag },
      },
    );
    return validateFinal(created);
  }

  // Large objects (> 8 MiB, e.g. big PDFs): stream with explicit FixedLengthStream
  // so R2 gets a known Content-Length without buffering 50 MiB in isolate memory.
  let lastError: unknown;
  for (let attempt = 0; attempt < PROMOTE_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      const alreadyPromoted = await bucket.head(input.finalKey);
      if (alreadyPromoted) return validateFinal(alreadyPromoted);
    }
    const source = await bucket.get(input.stagingKey, { onlyIf: { etagMatches: header.etag } });
    if (!source || !("body" in source)) {
      throw Errors.CONFLICT("Uploaded file changed; retry finalization");
    }
    try {
      let body: ReadableStream = source.body;
      if (typeof FixedLengthStream === "function") {
        const fixed = new FixedLengthStream(header.size);
        void source.body.pipeTo(fixed.writable).catch(() => undefined);
        body = fixed.readable;
      }
      const created = await bucket.put(input.finalKey, body, putOptions);
      return validateFinal(created ?? (await bucket.head(input.finalKey)));
    } catch (error) {
      lastError = error;
      if (!isRetryableR2Error(error) || attempt === PROMOTE_MAX_ATTEMPTS - 1) {
        throw error;
      }
      await sleep(PROMOTE_RETRY_DELAYS_MS[attempt] ?? 400);
    }
  }
  throw lastError;
}

/**
 * Write an immutable R2 object with `If-None-Match: "*"` and bounded retries.
 * If an earlier attempt committed the object before returning a retryable error,
 * a subsequent retry receives `null` from `If-None-Match`; verify ownership via
 * `head()` and treat the already-committed object as success.
 */
export async function putImmutableR2ObjectWithRetry(
  bucket: R2Bucket,
  key: string,
  bodyFactory: () => Promise<ArrayBuffer | ArrayBufferView | ReadableStream | null>,
  input: {
    contentType: string;
    owner: string;
    customMetadata?: Record<string, string>;
  },
): Promise<R2Object | null> {
  const created = await putR2ObjectWithRetry(bucket, key, bodyFactory, {
    onlyIf: new Headers({ "If-None-Match": "*" }),
    httpMetadata: { contentType: input.contentType },
    customMetadata: { ...input.customMetadata, uploadOwner: input.owner },
  });
  if (created) return created;
  const existing = await bucket.head(key);
  if (existing && existing.customMetadata?.uploadOwner === input.owner) {
    return existing;
  }
  return null;
}
