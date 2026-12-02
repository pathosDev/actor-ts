/**
 * Streamed file uploads: a `multipart/form-data` form whose files go to disk
 * chunk by chunk as they arrive, in constant memory, however large they are.
 *
 *   bun run examples/http/file-upload.ts
 *
 * The example uploads a form to itself and exits.  Against a running copy
 * (drop the self-upload at the bottom), the same request from a shell is:
 *
 *   curl -F owner=ada -F file=@photo.jpg http://localhost:8080/uploads
 */
import { open, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorSystem } from '../../src/index.js';
import {
  HttpError,
  Status,
  completeJson,
  multipartParts,
  path,
  post,
  streamedBody,
  type FilePart,
} from '../../src/http/index.js';
import { StreamedBodyOptions } from '../../src/http/StreamedBodyOptions.js';
import { MultipartOptions } from '../../src/http/MultipartOptions.js';

/** Write one file part to `directory` as it streams in; answers the bytes written. */
async function store(directory: string, part: FilePart): Promise<number> {
  // The name is the client's, sanitized by the framework: no directory part,
  // no control characters — but it may still be empty.
  if (part.filename === '') throw new HttpError(Status.BadRequest, `file "${part.name}" has no name`);
  const handle = await open(join(directory, part.filename), 'w');
  let written = 0;
  try {
    for await (const chunk of part.body) {
      await handle.write(chunk);
      written += chunk.byteLength;
    }
  } finally {
    await handle.close();
  }
  return written;
}

async function main(): Promise<void> {
  const system = ActorSystem.create('file-upload');
  const directory = await mkdtemp(join(tmpdir(), 'actor-ts-uploads-'));

  // The route's own cap bounds the whole request; the multipart caps bound
  // each part inside it.
  const bodyOptions = StreamedBodyOptions.create().withMaxBytes(512 * 1024 * 1024);
  const multipartOptions = MultipartOptions.create()
    .withMaxParts(20)
    .withMaxFileBytes(256 * 1024 * 1024);

  const routes = path(
    'uploads',
    post(
      streamedBody(bodyOptions, async (request) => {
        const fields: Record<string, string> = {};
        const files: Array<{ name: string; bytes: number }> = [];
        for await (const part of multipartParts(request, multipartOptions)) {
          if (part.kind === 'field') fields[part.name] = part.value;
          else files.push({ name: part.filename, bytes: await store(directory, part) });
        }
        return completeJson(Status.Created, { fields, files });
      }),
    ),
  );

  const binding = await system.http(0, { host: '127.0.0.1' }).bind(routes);

  // Upload a form to ourselves: one field and a 3 MiB file.
  const form = new FormData();
  form.append('owner', 'ada');
  form.append('file', new Blob([new Uint8Array(3 * 1024 * 1024).fill(7)]), 'payload.bin');
  const response = await fetch(`http://${binding.host}:${binding.port}/uploads`, { method: 'POST', body: form });
  const answer = (await response.json()) as { fields: Record<string, string>; files: Array<{ name: string; bytes: number }> };
  const onDisk = await stat(join(directory, 'payload.bin'));
  console.log(`upload answered ${response.status}: owner=${answer.fields.owner}`);
  console.log(`stored ${answer.files[0]!.name} (${answer.files[0]!.bytes} bytes, ${onDisk.size} on disk)`);

  await rm(directory, { recursive: true, force: true });
  await system.terminate();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
