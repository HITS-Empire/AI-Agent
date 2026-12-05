import { test } from "node:test";
import assert from "node:assert/strict";
import { PROJECT_NAME } from "@burmalda/shared";
import {
  approvalButtons,
  formatOwnerReply,
  isOwner,
  parseApprovalCallback,
  splitOwnerReply,
} from "./format";

test("ответ бота начинается с названия проекта", () => {
  const text = formatOwnerReply("привет");
  assert.equal(text.startsWith(PROJECT_NAME), true);
  assert.match(text, /привет/);
});

test("длинный ответ разбивается без потери текста и разрыва символа", () => {
  const header = formatOwnerReply("");
  const limit = 4096 - header.length;
  const exact = "а".repeat(limit);
  assert.deepEqual(splitOwnerReply(exact), [formatOwnerReply(exact)]);

  const text = `${exact.slice(1)}𐍈\n${exact}\nпоследняя строка`;
  const parts = splitOwnerReply(text);
  assert.equal(parts.length, 3);
  assert.ok(
    parts.every((part) => part.startsWith(header) && part.length <= 4096),
  );
  assert.equal(parts[0], formatOwnerReply(exact.slice(1)));
  assert.equal(parts.map((part) => part.slice(header.length)).join(""), text);
});

test("бот принимает запросы владельца только в личном чате", () => {
  assert.equal(isOwner(42, "private", "42"), true);
  assert.equal(isOwner(42, "group", "42"), false);
  assert.equal(isOwner(42, "supergroup", "42"), false);
  assert.equal(isOwner(42, undefined, "42"), false);
  assert.equal(isOwner(7, "private", "42"), false);
  assert.equal(isOwner(undefined, "private", "42"), false);
  assert.equal(isOwner(42, "private", ""), false);
});

test("кнопки подтверждения укладываются в callback_data и разбираются обратно", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const buttons = approvalButtons(id);
  assert.ok(buttons.yes.length <= 64);
  assert.deepEqual(parseApprovalCallback(buttons.yes), {
    requestId: id,
    approved: true,
  });
  assert.deepEqual(parseApprovalCallback(buttons.no), {
    requestId: id,
    approved: false,
  });
  assert.equal(parseApprovalCallback("нет"), undefined);
});
