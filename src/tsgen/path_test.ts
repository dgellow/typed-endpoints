import { assertEquals } from "@std/assert";
import { pathToTypeName } from "./path.ts";
import { pascalCase } from "./plan.ts";

// pascalCase tests

Deno.test("pascalCase converts kebab-case, snake_case, and path segments", () => {
  assertEquals(pascalCase("store-notification"), "StoreNotification");
  assertEquals(pascalCase("store_notification"), "StoreNotification");
  assertEquals(pascalCase("users/settings"), "UsersSettings");
  assertEquals(
    pascalCase("user-profile/settings_page"),
    "UserProfileSettingsPage",
  );
  assertEquals(pascalCase("users"), "Users");
  assertEquals(pascalCase(""), "");
  assertEquals(pascalCase("foo--bar"), "FooBar");
});

// pathToTypeName tests

Deno.test("pathToTypeName strips /api/ prefix", () => {
  assertEquals(pathToTypeName("/api/users"), "Users");
});

Deno.test("pathToTypeName strips /api/internal/ prefix", () => {
  assertEquals(
    pathToTypeName("/api/internal/store-notification"),
    "StoreNotification",
  );
});

Deno.test("pathToTypeName converts [param] to ByParam", () => {
  assertEquals(pathToTypeName("/api/users/[id]"), "UsersById");
});

Deno.test("pathToTypeName handles nested params", () => {
  assertEquals(
    pathToTypeName("/api/users/[userId]/posts/[postId]"),
    "UsersByUserIdPostsByPostId",
  );
});

Deno.test("pathToTypeName handles kebab-case paths", () => {
  assertEquals(pathToTypeName("/api/send-digest"), "SendDigest");
});

Deno.test("pathToTypeName handles catch-all params", () => {
  assertEquals(pathToTypeName("/api/files/[...path]"), "FilesByPath");
});
