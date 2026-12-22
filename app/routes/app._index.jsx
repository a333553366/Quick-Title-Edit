import { useState, useEffect, useMemo } from "react";
import {
  useLoaderData,
  useActionData,
  useSubmit,
  useNavigation,
} from "react-router";
import {
  Page,
  Card,
  BlockStack,
  InlineStack,
  Text,
  TextField,
  Select,
  Checkbox,
  Button,
  Banner,
  Badge,
  Divider,
  Box,
  Thumbnail,
  Modal,
  EmptyState,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";

// ================= 后端：拉取商品列表（支持搜索、状态筛选、分页） =================
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const url = new URL(request.url);
  const q = url.searchParams.get("q")?.trim() || "";
  const status = url.searchParams.get("status") || "ALL";
  const after = url.searchParams.get("after") || null;
  const before = url.searchParams.get("before") || null;

  const filters = [];
  if (q) filters.push(`title:*${q}*`);
  if (status !== "ALL") filters.push(`status:${status}`);
  const queryStr = filters.length > 0 ? filters.join(" AND ") : null;

  const variables = before
    ? { last: 50, before, query: queryStr }
    : { first: 50, after, query: queryStr };

  let products = [];
  let pageInfo = {
    hasNextPage: false,
    hasPreviousPage: false,
    startCursor: null,
    endCursor: null,
  };

  try {
    const res = await admin.graphql(
      `#graphql
      query QuickTitleProducts(
        $first: Int
        $last: Int
        $after: String
        $before: String
        $query: String
      ) {
        products(
          first: $first
          last: $last
          after: $after
          before: $before
          query: $query
          sortKey: UPDATED_AT
          reverse: true
        ) {
          pageInfo {
            hasNextPage
            hasPreviousPage
            startCursor
            endCursor
          }
          edges {
            node {
              id
              title
              vendor
              status
              featuredMedia {
                preview {
                  image {
                    url
                  }
                }
              }
            }
          }
        }
      }`,
      { variables }
    );

    const json = await res.json();
    const connection = json?.data?.products;
    pageInfo = connection?.pageInfo || pageInfo;
    products = (connection?.edges || []).map(({ node }) => ({
      id: node.id,
      title: node.title,
      vendor: node.vendor || "",
      status: node.status,
      image: node.featuredMedia?.preview?.image?.url || "",
    }));
  } catch (err) {
    console.error("Failed to load products:", err);
  }

  return { products, pageInfo, q, status };
};

// ================= 后端：批量修改标题 / 批量删除商品 =================
export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  try {
    const formData = await request.formData();
    const intent = formData.get("intent");

    // 1. 批量删除商品
    if (intent === "delete") {
      const ids = JSON.parse(formData.get("ids") || "[]");
      if (!Array.isArray(ids) || ids.length === 0) {
        return { ok: false, intent: "delete", error: "No products selected for deletion." };
      }

      let deletedCount = 0;
      const errors = [];

      for (const id of ids) {
        const res = await admin.graphql(
          `#graphql
          mutation QuickDeleteProduct($input: ProductDeleteInput!) {
            productDelete(input: $input) {
              deletedProductId
              userErrors {
                field
                message
              }
            }
          }`,
          { variables: { input: { id } } }
        );

        const data = await res.json();
        const userErrors = data?.data?.productDelete?.userErrors || [];
        if (userErrors.length > 0) {
          errors.push(userErrors[0].message);
        } else {
          deletedCount += 1;
        }
      }

      return {
        ok: errors.length === 0,
        intent: "delete",
        count: deletedCount,
        failed: errors.length,
        error: errors.length > 0 ? errors.slice(0, 3).join(" | ") : null,
      };
    }

    // 2. 批量更新标题（含撤销）
    const items = JSON.parse(formData.get("items") || "[]");
    const isUndo = intent === "undo";

    if (!Array.isArray(items) || items.length === 0) {
      return { ok: false, intent: "update", error: "No title changes to save." };
    }

    let updatedCount = 0;
    const errors = [];

    for (const item of items) {
      const cleanTitle = (item.title || "").trim();
      if (!item.id || !cleanTitle) {
        errors.push(`Skipped empty title for ${item.oldTitle || item.id}`);
        continue;
      }

      const res = await admin.graphql(
        `#graphql
        mutation QuickUpdateTitle($product: ProductUpdateInput!) {
          productUpdate(product: $product) {
            product {
              id
              title
            }
            userErrors {
              field
              message
            }
          }
        }`,
        {
          variables: {
            product: {
              id: item.id,
              title: cleanTitle,
            },
          },
        }
      );

      const data = await res.json();
      const userErrors = data?.data?.productUpdate?.userErrors || [];
      if (userErrors.length > 0) {
        errors.push(`${item.oldTitle || item.id}: ${userErrors[0].message}`);
      } else {
        updatedCount += 1;
      }
    }

    return {
      ok: errors.length === 0,
      intent: isUndo ? "undo" : "update",
      count: updatedCount,
      failed: errors.length,
      error: errors.length > 0 ? errors.slice(0, 3).join(" | ") : null,
    };
  } catch (err) {
    console.error("Action failed:", err);
    return {
      ok: false,
      intent: "error",
      error: "Unexpected server error. Please try again.",
    };
  }
};

// ================= 工具函数：按规则生成新标题 =================
function applyTitleRule(currentTitle, vendor, rule) {
  let result = currentTitle;
  const {
    mode,
    prefix,
    suffix,
    findText,
    replaceText,
    removeText,
    caseSensitive,
    caseType,
    maxLen,
  } = rule;

  if (mode === "prefix") {
    result = `${prefix}${currentTitle}`;
  } else if (mode === "suffix") {
    result = `${currentTitle}${suffix}`;
  } else if (mode === "replace" && findText) {
    const escaped = findText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = currentTitle.replace(
      new RegExp(escaped, caseSensitive ? "g" : "gi"),
      replaceText
    );
  } else if (mode === "remove" && removeText) {
    const escaped = removeText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = currentTitle
      .replace(new RegExp(escaped, caseSensitive ? "g" : "gi"), "")
      .replace(/\s{2,}/g, " ");
  } else if (mode === "case") {
    if (caseType === "upper") {
      result = currentTitle.toUpperCase();
    } else if (caseType === "lower") {
      result = currentTitle.toLowerCase();
    } else if (caseType === "title") {
      result = currentTitle.replace(
        /\w\S*/g,
        (txt) => txt.charAt(0).toUpperCase() + txt.slice(1).toLowerCase()
      );
    }
  } else if (mode === "clean") {
    result = currentTitle
      .replace(/\s+/g, " ")
      .replace(/^[-–—|/\s]+|[-–—|/\s]+$/g, "");
  } else if (mode === "append_vendor" && vendor) {
    if (!currentTitle.toLowerCase().includes(vendor.toLowerCase())) {
      result = `${currentTitle} - ${vendor}`;
    }
  } else if (mode === "prepend_vendor" && vendor) {
    if (!currentTitle.toLowerCase().includes(vendor.toLowerCase())) {
      result = `${vendor} - ${currentTitle}`;
    }
  } else if (mode === "truncate") {
    const limit = Math.max(5, parseInt(maxLen, 10) || 70);
    if (currentTitle.length > limit) {
      result = currentTitle.slice(0, limit);
    }
  }

  return result.trim();
}

// ================= 前端：Quick Title Edit 主界面 =================
export default function QuickTitleEdit() {
  const { products, pageInfo, q, status } = useLoaderData();
  const actionData = useActionData();
  const submit = useSubmit();
  const navigation = useNavigation();

  const submittingIntent = navigation.formData?.get("intent");
  const isSaving =
    navigation.state === "submitting" &&
    (submittingIntent === "update" || submittingIntent === "undo");
  const isDeleting =
    navigation.state === "submitting" && submittingIntent === "delete";

  const [search, setSearch] = useState(q);
  const [statusFilter, setStatusFilter] = useState(status);
  const [selectedIds, setSelectedIds] = useState([]);
  const [drafts, setDrafts] = useState({});
  const [lastBackup, setLastBackup] = useState([]);
  const [showBanner, setShowBanner] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);

  const [rule, setRule] = useState({
    mode: "prefix",
    prefix: "",
    suffix: "",
    findText: "",
    replaceText: "",
    removeText: "",
    caseSensitive: false,
    caseType: "title",
    maxLen: "70",
  });

  // 商品列表刷新时同步草稿与选中状态
  useEffect(() => {
    const map = {};
    const validIds = new Set();
    products.forEach((p) => {
      map[p.id] = p.title;
      validIds.add(p.id);
    });
    setDrafts(map);
    setSelectedIds((prev) => prev.filter((id) => validIds.has(id)));
  }, [products]);

  useEffect(() => {
    if (actionData) {
      setShowBanner(true);
      if (actionData.intent === "delete") {
        setDeleteModalOpen(false);
        setSelectedIds([]);
      }
    }
  }, [actionData]);

  // 统计所有有变动的标题
  const changedItems = useMemo(() => {
    return products
      .filter((p) => {
        const next = (drafts[p.id] ?? p.title).trim();
        return next.length > 0 && next !== p.title;
      })
      .map((p) => ({
        id: p.id,
        oldTitle: p.title,
        title: (drafts[p.id] ?? p.title).trim(),
      }));
  }, [products, drafts]);

  const overSeoCount = useMemo(
    () => products.filter((p) => (drafts[p.id] ?? p.title).length > 70).length,
    [products, drafts]
  );

  const allSelected =
    products.length > 0 && selectedIds.length === products.length;

  const toggleSelectAll = (checked) => {
    setSelectedIds(checked ? products.map((p) => p.id) : []);
  };

  const toggleSelectOne = (id, checked) => {
    setSelectedIds((prev) =>
      checked ? [...prev, id] : prev.filter((item) => item !== id)
    );
  };

  // 将批量规则应用到已勾选的商品草稿
  const handleApplyRuleToSelected = () => {
    if (selectedIds.length === 0) return;
    const selectedSet = new Set(selectedIds);
    const nextDrafts = { ...drafts };

    products.forEach((p) => {
      if (!selectedSet.has(p.id)) return;
      const current = nextDrafts[p.id] ?? p.title;
      const updated = applyTitleRule(current, p.vendor, rule);
      if (updated) {
        nextDrafts[p.id] = updated;
      }
    });

    setDrafts(nextDrafts);
  };

  // 直接应用并立刻保存选中商品的标题修改
  const handleApplyAndSave = () => {
    if (selectedIds.length === 0) return;
    const selectedSet = new Set(selectedIds);
    const batch = [];

    products.forEach((p) => {
      if (!selectedSet.has(p.id)) return;
      const current = drafts[p.id] ?? p.title;
      const updated = applyTitleRule(current, p.vendor, rule);
      if (updated && updated !== p.title) {
        batch.push({ id: p.id, oldTitle: p.title, title: updated });
      }
    });

    if (batch.length === 0) return;
    setLastBackup(batch.map((i) => ({ id: i.id, title: i.oldTitle })));
    setShowBanner(false);
    submit(
      { intent: "update", items: JSON.stringify(batch) },
      { method: "post" }
    );
  };

  // 保存所有列表中的修改（包含手动改的 + 批量预览改的）
  const handleSaveChanges = () => {
    if (changedItems.length === 0) return;
    setLastBackup(changedItems.map((i) => ({ id: i.id, title: i.oldTitle })));
    setShowBanner(false);
    submit(
      { intent: "update", items: JSON.stringify(changedItems) },
      { method: "post" }
    );
  };

  // 撤销上一次保存
  const handleUndo = () => {
    if (lastBackup.length === 0) return;
    setShowBanner(false);
    submit(
      { intent: "undo", items: JSON.stringify(lastBackup) },
      { method: "post" }
    );
    setLastBackup([]);
  };

  // 放弃当前未保存的草稿
  const handleDiscardDrafts = () => {
    const map = {};
    products.forEach((p) => {
      map[p.id] = p.title;
    });
    setDrafts(map);
  };

  // 确认批量删除选中商品
  const handleConfirmDelete = () => {
    if (selectedIds.length === 0) return;
    setShowBanner(false);
    submit(
      { intent: "delete", ids: JSON.stringify(selectedIds) },
      { method: "post" }
    );
  };

  // 搜索 / 筛选 / 分页
  const handleQuery = (overrides = {}) => {
    const params = {
      q: overrides.q !== undefined ? overrides.q : search,
      status: overrides.status !== undefined ? overrides.status : statusFilter,
    };
    if (overrides.after) params.after = overrides.after;
    if (overrides.before) params.before = overrides.before;
    submit(params, { method: "get" });
  };

  const renderBanner = () => {
    if (!showBanner || !actionData) return null;

    if (actionData.ok) {
      let title = `Saved ${actionData.count} product title(s)`;
      if (actionData.intent === "undo") {
        title = `Reverted ${actionData.count} product title(s)`;
      } else if (actionData.intent === "delete") {
        title = `Deleted ${actionData.count} product(s) permanently`;
      }
      return (
        <Banner
          title={title}
          tone="success"
          onDismiss={() => setShowBanner(false)}
        />
      );
    }

    return (
      <Banner
        title={`Operation completed with ${actionData.failed || 1} issue(s)`}
        tone="critical"
        onDismiss={() => setShowBanner(false)}
      >
        <p>{actionData.error}</p>
      </Banner>
    );
  };

  return (
    <Page
      title="Quick Title Edit"
      subtitle="Bulk edit product titles, fine-tune inline, or clean up products safely"
      primaryAction={{
        content: isSaving ? "Saving..." : `Save ${changedItems.length} Change(s)`,
        onAction: handleSaveChanges,
        loading: isSaving,
        disabled: changedItems.length === 0,
      }}
      secondaryActions={[
        ...(lastBackup.length > 0
          ? [{ content: "Undo Last Save", onAction: handleUndo }]
          : []),
        ...(changedItems.length > 0
          ? [{ content: "Discard Edits", onAction: handleDiscardDrafts }]
          : []),
      ]}
    >
      <BlockStack gap="400">
        {renderBanner()}

        {/* 1. 顶部批量修改规则面板 */}
        <Card>
          <BlockStack gap="400">
            <InlineStack align="space-between" blockAlign="center" wrap>
              <Text as="h2" variant="headingMd">
                Bulk Edit Rules
              </Text>
              <Text as="span" variant="bodySm" tone="subdued">
                {selectedIds.length > 0
                  ? `${selectedIds.length} product(s) selected`
                  : "Select products below to apply bulk actions"}
              </Text>
            </InlineStack>

            <InlineStack gap="300" blockAlign="end" wrap>
              <Box minWidth="240px">
                <Select
                  label="Bulk action"
                  options={[
                    { label: "Add prefix (before title)", value: "prefix" },
                    { label: "Add suffix (after title)", value: "suffix" },
                    { label: "Find and replace text", value: "replace" },
                    { label: "Remove text from title", value: "remove" },
                    { label: "Change letter case", value: "case" },
                    { label: "Clean extra spaces & symbols", value: "clean" },
                    { label: "Append Vendor (Title - Vendor)", value: "append_vendor" },
                    { label: "Prepend Vendor (Vendor - Title)", value: "prepend_vendor" },
                    { label: "Truncate to max length", value: "truncate" },
                  ]}
                  value={rule.mode}
                  onChange={(val) => setRule((prev) => ({ ...prev, mode: val }))}
                />
              </Box>

              {rule.mode === "prefix" && (
                <Box minWidth="240px">
                  <TextField
                    label="Prefix text"
                    value={rule.prefix}
                    onChange={(val) => setRule((prev) => ({ ...prev, prefix: val }))}
                    placeholder="e.g. [Summer Sale] "
                    autoComplete="off"
                  />
                </Box>
              )}

              {rule.mode === "suffix" && (
                <Box minWidth="240px">
                  <TextField
                    label="Suffix text"
                    value={rule.suffix}
                    onChange={(val) => setRule((prev) => ({ ...prev, suffix: val }))}
                    placeholder="e.g.  - Free Shipping"
                    autoComplete="off"
                  />
                </Box>
              )}

              {rule.mode === "replace" && (
                <>
                  <Box minWidth="180px">
                    <TextField
                      label="Find text"
                      value={rule.findText}
                      onChange={(val) =>
                        setRule((prev) => ({ ...prev, findText: val }))
                      }
                      placeholder="e.g. 2025"
                      autoComplete="off"
                    />
                  </Box>
                  <Box minWidth="180px">
                    <TextField
                      label="Replace with"
                      value={rule.replaceText}
                      onChange={(val) =>
                        setRule((prev) => ({ ...prev, replaceText: val }))
                      }
                      placeholder="e.g. 2026"
                      autoComplete="off"
                    />
                  </Box>
                  <Box paddingBlockEnd="100">
                    <Checkbox
                      label="Case-sensitive"
                      checked={rule.caseSensitive}
                      onChange={(val) =>
                        setRule((prev) => ({ ...prev, caseSensitive: val }))
                      }
                    />
                  </Box>
                </>
              )}

              {rule.mode === "remove" && (
                <>
                  <Box minWidth="220px">
                    <TextField
                      label="Text to remove from title"
                      value={rule.removeText}
                      onChange={(val) =>
                        setRule((prev) => ({ ...prev, removeText: val }))
                      }
                      placeholder="e.g. [Promo] or 2025"
                      autoComplete="off"
                    />
                  </Box>
                  <Box paddingBlockEnd="100">
                    <Checkbox
                      label="Case-sensitive"
                      checked={rule.caseSensitive}
                      onChange={(val) =>
                        setRule((prev) => ({ ...prev, caseSensitive: val }))
                      }
                    />
                  </Box>
                </>
              )}

              {rule.mode === "case" && (
                <Box minWidth="220px">
                  <Select
                    label="Target case"
                    options={[
                      { label: "Title Case", value: "title" },
                      { label: "UPPERCASE", value: "upper" },
                      { label: "lowercase", value: "lower" },
                    ]}
                    value={rule.caseType}
                    onChange={(val) =>
                      setRule((prev) => ({ ...prev, caseType: val }))
                    }
                  />
                </Box>
              )}

              {rule.mode === "truncate" && (
                <Box width="120px">
                  <TextField
                    label="Max chars"
                    type="number"
                    value={rule.maxLen}
                    onChange={(val) => setRule((prev) => ({ ...prev, maxLen: val }))}
                    autoComplete="off"
                  />
                </Box>
              )}

              <InlineStack gap="200">
                <Button
                  onClick={handleApplyRuleToSelected}
                  disabled={selectedIds.length === 0}
                >
                  Preview on Selected ({selectedIds.length})
                </Button>
                <Button
                  variant="primary"
                  onClick={handleApplyAndSave}
                  disabled={selectedIds.length === 0}
                  loading={isSaving}
                >
                  Apply &amp; Save Now
                </Button>
              </InlineStack>
            </InlineStack>
          </BlockStack>
        </Card>

        {/* 2. 商品筛选、勾选与逐行编辑列表 */}
        <Card>
          <BlockStack gap="400">
            {/* 搜索与状态栏 */}
            <InlineStack gap="300" align="space-between" blockAlign="center" wrap>
              <InlineStack gap="200" blockAlign="center" wrap>
                <Box minWidth="240px">
                  <TextField
                    label="Search products"
                    labelHidden
                    value={search}
                    onChange={setSearch}
                    placeholder="Search by product title..."
                    autoComplete="off"
                  />
                </Box>
                <Select
                  label="Status filter"
                  labelHidden
                  options={[
                    { label: "All statuses", value: "ALL" },
                    { label: "Active", value: "ACTIVE" },
                    { label: "Draft", value: "DRAFT" },
                    { label: "Archived", value: "ARCHIVED" },
                  ]}
                  value={statusFilter}
                  onChange={(val) => {
                    setStatusFilter(val);
                    handleQuery({ status: val });
                  }}
                />
                <Button onClick={() => handleQuery()}>Search</Button>
              </InlineStack>

              <InlineStack gap="200" blockAlign="center">
                <Badge tone="info">{changedItems.length} edited</Badge>
                <Badge tone={overSeoCount > 0 ? "warning" : "success"}>
                  {overSeoCount} over 70 chars
                </Badge>
              </InlineStack>
            </InlineStack>

            <Divider />

            {/* 全选与批量删除工具栏 */}
            <InlineStack align="space-between" blockAlign="center" wrap>
              <Checkbox
                label={`Select all (${selectedIds.length} / ${products.length})`}
                checked={allSelected}
                onChange={toggleSelectAll}
                disabled={products.length === 0}
              />

              <Button
                tone="critical"
                variant="secondary"
                disabled={selectedIds.length === 0}
                loading={isDeleting}
                onClick={() => setDeleteModalOpen(true)}
              >
                Delete Selected Products ({selectedIds.length})
              </Button>
            </InlineStack>

            <Divider />

            {/* 商品列表 */}
            {products.length === 0 ? (
              <EmptyState heading="No products found" image="">
                <p>Try adjusting your search keywords or status filter.</p>
              </EmptyState>
            ) : (
              <BlockStack gap="300">
                {products.map((p, idx) => {
                  const isChecked = selectedIds.includes(p.id);
                  const val = drafts[p.id] ?? p.title;
                  const isModified = val.trim() !== p.title;
                  const len = val.length;

                  return (
                    <BlockStack key={p.id} gap="300">
                      {idx > 0 && <Divider />}
                      <InlineStack gap="300" blockAlign="center" wrap={false}>
                        <Checkbox
                          label=""
                          labelHidden
                          checked={isChecked}
                          onChange={(checked) => toggleSelectOne(p.id, checked)}
                        />
                        <Thumbnail
                          source={
                            p.image ||
                            "https://cdn.shopify.com/s/files/1/0533/2089/files/placeholder-images-image_large.png"
                          }
                          alt={p.title}
                          size="small"
                        />
                        <Box width="100%">
                          <BlockStack gap="150">
                            <TextField
                              label={p.title}
                              labelHidden
                              value={val}
                              onChange={(v) =>
                                setDrafts((prev) => ({ ...prev, [p.id]: v }))
                              }
                              autoComplete="off"
                            />
                            <InlineStack
                              gap="200"
                              align="space-between"
                              blockAlign="center"
                              wrap
                            >
                              <InlineStack gap="200" blockAlign="center" wrap>
                                <Badge
                                  tone={
                                    p.status === "ACTIVE" ? "success" : "subdued"
                                  }
                                >
                                  {p.status}
                                </Badge>
                                {p.vendor && (
                                  <Text as="span" variant="bodySm" tone="subdued">
                                    Vendor: {p.vendor}
                                  </Text>
                                )}
                                <Badge tone={len > 70 ? "warning" : "success"}>
                                  {len} chars
                                </Badge>
                                {isModified && (
                                  <Badge tone="attention">Modified</Badge>
                                )}
                              </InlineStack>

                              {isModified && (
                                <Button
                                  size="slim"
                                  variant="plain"
                                  onClick={() =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [p.id]: p.title,
                                    }))
                                  }
                                >
                                  Reset
                                </Button>
                              )}
                            </InlineStack>
                            {isModified && (
                              <Text as="span" variant="bodySm" tone="subdued">
                                Original: {p.title}
                              </Text>
                            )}
                          </BlockStack>
                        </Box>
                      </InlineStack>
                    </BlockStack>
                  );
                })}
              </BlockStack>
            )}

            {/* 分页按钮 */}
            {(pageInfo.hasPreviousPage || pageInfo.hasNextPage) && (
              <>
                <Divider />
                <InlineStack align="center" gap="300">
                  <Button
                    disabled={!pageInfo.hasPreviousPage}
                    onClick={() =>
                      handleQuery({ before: pageInfo.startCursor })
                    }
                  >
                    Previous 50
                  </Button>
                  <Button
                    disabled={!pageInfo.hasNextPage}
                    onClick={() => handleQuery({ after: pageInfo.endCursor })}
                  >
                    Next 50
                  </Button>
                </InlineStack>
              </>
            )}
          </BlockStack>
        </Card>
      </BlockStack>

      {/* 批量删除商品二次确认弹窗 */}
      <Modal
        open={deleteModalOpen}
        onClose={() => setDeleteModalOpen(false)}
        title={`Delete ${selectedIds.length} product(s)?`}
        primaryAction={{
          content: isDeleting ? "Deleting..." : "Delete permanently",
          destructive: true,
          loading: isDeleting,
          onAction: handleConfirmDelete,
        }}
        secondaryActions={[
          {
            content: "Cancel",
            onAction: () => setDeleteModalOpen(false),
          },
        ]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            <Text as="p">
              You are about to permanently delete{" "}
              <strong>{selectedIds.length}</strong> selected product(s) from your
              Shopify store. This action cannot be undone.
            </Text>
            <Text as="p" tone="subdued">
              If you only want to remove words from product titles, cancel this
              dialog and use &ldquo;Remove text from title&rdquo; in Bulk Edit
              Rules instead.
            </Text>
          </BlockStack>
        </Modal.Section>
      </Modal>
    </Page>
  );
}
