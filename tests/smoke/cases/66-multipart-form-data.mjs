/**
 * Smoke case: the multipart parser reads what this runtime's own `FormData`
 * encoder writes (#807).
 *
 * Runtime-sensitive because the encoder is: Bun, undici on Node and Deno each
 * serialize a `FormData` themselves — their own boundary alphabet and length,
 * their own quoting of names and file names, and whether a file part's
 * `Content-Type` gains a charset — and a parser checked only against Bun's
 * output, or against bodies built by hand, would meet the other two for the
 * first time in production.  The streamed reader also rests on
 * `ReadableStream` and `Buffer.indexOf`, both runtime-provided.
 */
export const name = 'multipart form data';
export const description = "this runtime's FormData encoding decodes back, buffered and streamed, file names sanitized";

export async function run({ loadEntry }) {
  const { decodeMultipartForm, multipartParts, UploadedFile } = await loadEntry('http');

  const form = new FormData();
  form.append('title', 'Grüße "quoted"');
  form.append('tag', 'a');
  form.append('tag', 'b');
  form.append('upload', new Blob([new Uint8Array([0, 13, 10, 45, 45, 255])], { type: 'application/x-test' }), 'dir/réport.bin');

  // The runtime's encoder: the bytes and the Content-Type with its boundary.
  const encoded = new Response(form);
  const contentType = encoded.headers.get('content-type');
  const bytes = new Uint8Array(await encoded.arrayBuffer());
  const request = { method: 'POST', path: '/', headers: { 'content-type': contentType }, query: {}, params: {}, body: bytes };

  const decoded = decodeMultipartForm(request);
  assert(decoded.title === 'Grüße "quoted"', `the title field decoded as ${JSON.stringify(decoded.title)}`);
  assert(JSON.stringify(decoded.tag) === '["a","b"]', `the repeated field decoded as ${JSON.stringify(decoded.tag)}`);
  const upload = decoded.upload;
  assert(upload instanceof UploadedFile, 'the file part did not decode to an UploadedFile');
  assert([...upload.bytes].join(',') === '0,13,10,45,45,255', `the file bytes decoded as ${[...upload.bytes]}`);
  // Some encoders keep the directory part of a name, some drop it; either way none reaches the handler.
  assert(upload.filename === 'réport.bin', `the file name decoded as ${JSON.stringify(upload.filename)}`);

  const streamed = { ...request, body: new Blob([bytes]).stream() };
  const names = [];
  for await (const part of multipartParts(streamed)) {
    names.push(part.name);
    if (part.kind === 'file') {
      const length = (await new Response(part.body).arrayBuffer()).byteLength;
      assert(length === 6, `the streamed file carried ${length} bytes`);
    }
  }
  assert(names.join(',') === 'title,tag,tag,upload', `the streamed parts were ${names.join(',')}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
