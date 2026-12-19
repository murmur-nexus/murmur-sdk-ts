import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTENT_TYPE_NOT_SUPPORTED_CODE,
  TASK_NOT_CANCELABLE_CODE,
  TASK_NOT_FOUND_CODE,
  UNSUPPORTED_OPERATION_CODE,
  VERSION_NOT_SUPPORTED_CODE,
} from "./errors.js";

test("the JSON-RPC error code constants are the values murmur's door documents", () => {
  assert.equal(TASK_NOT_FOUND_CODE, -32001);
  assert.equal(TASK_NOT_CANCELABLE_CODE, -32002);
  assert.equal(UNSUPPORTED_OPERATION_CODE, -32004);
  assert.equal(CONTENT_TYPE_NOT_SUPPORTED_CODE, -32005);
  assert.equal(VERSION_NOT_SUPPORTED_CODE, -32009);
});
