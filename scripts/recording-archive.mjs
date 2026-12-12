// The backup volume holds only flat ciphertext files. Use the same ustar
// reader for preflight and extraction. Never apply paths, links or permissions
// from a general-purpose archive to the volume.
import assert from "node:assert/strict";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

const limit = 0o77777777777;
const filename = /^[A-Za-z0-9][A-Za-z0-9._-]{0,96}$/;
const zeroBlock = Buffer.alloc(512);

function checksum(header) {
  let sum = 0;
  for (let i = 0; i < header.length; i++)
    sum += i >= 148 && i < 156 ? 32 : header[i];
  return sum;
}

function parseHeader(header) {
  function field(start, length) {
    const text = header.toString("latin1", start, start + length);
    const end = text.indexOf("\0");
    if (end === -1) return text;
    assert(
      /^\0+$/.test(text.slice(end)),
      "Invalid recordings archive field padding",
    );
    return text.slice(0, end);
  }
  function octal(start, length) {
    const value = header.toString("latin1", start, start + length);
    assert(/^ *[0-7]+[\0 ]*$/.test(value), "Invalid recordings archive number");
    return Number.parseInt(value, 8);
  }
  assert(
    octal(148, 8) === checksum(header),
    "Recordings archive header checksum mismatch",
  );
  assert(
    field(257, 6) === "ustar" &&
      field(263, 2) === "00" &&
      !field(345, 155) &&
      !field(157, 100),
    "Unsupported recordings archive header",
  );
  const name = field(0, 100),
    bytes = octal(124, 12);
  if (header[156] === 53 && (name === "." || name === "./")) {
    assert(bytes === 0, "Invalid recordings archive directory");
    return { name: ".", bytes: 0 };
  }
  assert(
    (header[156] === 48 || header[156] === 0) &&
      name.startsWith("./") &&
      filename.test(name.slice(2)),
    "Recordings archive contains an unsafe name or file type",
  );
  assert(
    bytes <= limit,
    "Recordings archive exceeds the 8 GiB minus 1 byte per-file limit",
  );
  return { name: name.slice(2), bytes };
}

function fileHeader(name, bytes) {
  const header = Buffer.alloc(512);
  const octal = (n, digits) => n.toString(8).padStart(digits, "0");
  header.write("./" + name, 0, "ascii");
  header.write("0000600", 100);
  header.write("0000000", 108);
  header.write("0000000", 116);
  header.write(octal(bytes, 11), 124);
  header.write("00000000000", 136);
  header[156] = 48;
  header.write("ustar\0" + "00", 257);
  header.write(octal(checksum(header), 6) + "\0 ", 148);
  return header;
}

// The container passes blocking pipes for stdin/stdout. A single read or
// write need not fill a block, even when there are more bytes to transfer.
function readBlock(fd, buffer, eof = false) {
  let offset = 0;
  while (offset < buffer.length) {
    const n = readSync(fd, buffer, offset, buffer.length - offset);
    if (n === 0 && offset === 0 && eof) return false;
    assert(n > 0, "Truncated recordings archive payload");
    offset += n;
  }
  return true;
}
function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const n = writeSync(fd, buffer, offset, buffer.length - offset);
    assert(n > 0, "Short write to recordings archive");
    offset += n;
  }
}
function copy(input, output, bytes, scratch) {
  while (bytes > 0) {
    const block = scratch.subarray(0, Math.min(scratch.length, bytes));
    readBlock(input, block);
    if (output !== undefined) writeAll(output, block);
    bytes -= block.length;
  }
}
const padding = (size) => (512 - (size % 512)) % 512;

export function packRecordings(directory, output) {
  const scratch = Buffer.alloc(64 * 1024);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    assert(
      entry.isFile() && filename.test(entry.name),
      "Ciphertext volume must contain only flat regular files",
    );
    const fd = openSync(
      join(directory, entry.name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = fstatSync(fd);
      assert(
        before.isFile() && before.size <= limit,
        "Backup supports regular files up to 8 GiB minus 1 byte",
      );
      writeAll(output, fileHeader(entry.name, before.size));
      copy(fd, output, before.size, scratch);
      writeAll(output, zeroBlock.subarray(0, padding(before.size)));
      const after = fstatSync(fd);
      assert(
        before.size === after.size && before.ctimeMs === after.ctimeMs,
        "Recording changed during backup",
      );
    } finally {
      closeSync(fd);
    }
  }
  writeAll(output, zeroBlock);
  writeAll(output, zeroBlock);
}

export function unpackRecordings(input, directory) {
  const seen = new Set();
  const header = Buffer.alloc(512),
    scratch = Buffer.alloc(64 * 1024);
  let zeros = 0;
  while (readBlock(input, header, true)) {
    if (header.equals(zeroBlock)) {
      zeros++;
      continue;
    }
    assert(zeros === 0, "Unexpected data after recordings archive terminator");
    const { name, bytes } = parseHeader(header);
    assert(!seen.has(name), "Recordings archive contains duplicate names");
    seen.add(name);
    if (name === ".") continue;
    // Exclusive creation prevents overwriting existing files or following links.
    const fd = directory
      ? openSync(join(directory, name), "wx", 0o600)
      : undefined;
    try {
      copy(input, fd, bytes, scratch);
      const pad = scratch.subarray(0, padding(bytes));
      readBlock(input, pad);
      assert(
        pad.every((byte) => byte === 0),
        "Invalid recordings archive padding",
      );
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  assert(zeros >= 2, "Missing recordings archive terminator");
}
