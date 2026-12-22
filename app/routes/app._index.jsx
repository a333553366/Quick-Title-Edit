import { useState, useEffect, useMemo } from "react";
import { useLoaderData, useActionData, useSubmit, useNavigation } from "react-router";
import {
  Page, Card, BlockStack, InlineStack, Text, TextField, Select,
  Button, Banner, Badge, Divider, Box, Thumbnail, Tabs,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";

// ================= 后端：拉取商品（含 Vendor 与状态筛选） =================
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const url = new URL(request.url);
  const q = url.searchParams.get("q")?.trim() || "";
  const status = url.searchParams.get("status") || "ALL";

  const filters = [];
  if (q) filters.push(`title:*${q}*`);
  if (status !== "ALL") filters.push(`status:${status}`);

  let products = [];
  try {
    const res = await admin.graphql(
      `#graphql
      query QuickTitleProducts($query: String) {
        products(first: 50, query: $query, sortKey: TITLE) {
          edges {
            node {
              id
              title
              vendor
              status
              featuredMedia { preview { image { url } } }
            }
          }
        }
      }`,
      { variables: { query: filters.length ? filters.join(" AND ") : null } }
    );
    const json = await res.json();
    products = (json?.data?.products?.edges || []).map(({ node }) => ({
      id: node.id,
      title: node.title,
      vendor: node.vendor || "",
      status: node.status,
      image: node.featuredMedia?.preview?.image?.url || "",
    }));
  } catch (err) {
    console.error("Loader error:", err);
  }
  return { products, q, status };
};

// ================= 后端：批量提交标题修改 =================
export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  try {
    const formData = await request.formData();
    const items = JSON.parse(formData.get("items") || "[]");
    const isUndo = formData.get("isUndo") === "true";

    if (!Array.isArray(items) || items.length === 0) {
      return { ok: false, error: "No title changes to save." };
    }

    let updated = 0;
    const errors = [];
    for (const item of items) {
      const title = (item.title || "").trim();
      if (!item.id || !title) {
        errors.push(`Empty title skipped (${item.id})`);
        continue;
      }
      const res = await admin.graphql(
        `#graphql
        mutation QuickUpdateTitle($product: ProductUpdateInput!) {
          productUpdate(product: $product) {
            product { id title }
            userErrors { message }
          }
        }`,
        { variables: { product: { id: item.id, title } } }
      );
      const data = await res.json();
      const userErrors = data?.data?.productUpdate?.userErrors || [];
      if (userErrors.length) errors.push(userErrors[0].message);
      else updated += 1;
    }

    return {
      ok: errors.length === 0,
      updated,
      failed: errors.length,
      isUndo,
      error: errors.length ? errors.slice(0, 3).join(" | ") : null,
    };
  } catch (err) {
    console.error("Action error:", err);
    return { ok: false, error: "Failed to save titles. Please try again." };
  }
};

// ================= 前端：Quick Title Edit 主界面 =================
export default function QuickTitleEdit() {
  const { products, q, status } = useLoaderData();
  const actionData = useActionData();
  const submit = useSubmit();
  const navigation = useNavigation();
  const isSaving = navigation.state === "submitting";

  const [tab, setTab] = useState(0);
  const [search, setSearch] = useState(q);
  const [statusFilter, setStatusFilter] = useState(status);
  const [drafts, setDrafts] = useState({});
  const [lastBackup, setLastBackup] = useState([]);
  const [showBanner, setShowBanner] = useState(false);

  // 智能批量工具参数
  const [tool, setTool] = useState("clean");
  const [toolValue, setToolValue] = useState("");
  const [maxLen, setMaxLen] = useState("70");

  useEffect(() => {
    const map = {};
    products.forEach((p) => { map[p.id] = p.title; });
    setDrafts(map);
  }, [products]);

  useEffect(() => {
    if (actionData) setShowBanner(true);
  }, [actionData]);

  // 统计有变动的商品
  const changedItems = useMemo(() => {
    return products
      .filter((p) => {
        const next = (drafts[p.id] ?? p.title).trim();
        return next && next !== p.title;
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

  // 应用智能整理到当前列表草稿（不直接写库，方便二次微调）
  const applySmartTool = () => {
    const nextDrafts = { ...drafts };
    const limit = Math.max(10, parseInt(maxLen, 10) || 70);

    products.forEach((p) => {
      let t = nextDrafts[p.id] ?? p.title;
      if (tool === "clean") {
        t = t.replace(/\s+/g, " ").replace(/^[-–—|/\s]+|[-–—|/\s]+$/g, "").trim();
      } else if (tool === "append_vendor" && p.vendor) {
        if (!t.toLowerCase().includes(p.vendor.toLowerCase())) t = `${t} - ${p.vendor}`;
      } else if (tool === "prepend_vendor" && p.vendor) {
        if (!t.toLowerCase().includes(p.vendor.toLowerCase())) t = `${p.vendor} - ${t}`;
      } else if (tool === "truncate" && t.length > limit) {
        t = t.slice(0, limit).trim();
      } else if (tool === "remove_word" && toolValue.trim()) {
        const esc = toolValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        t = t.replace(new RegExp(esc, "gi"), "").replace(/\s{2,}/g, " ").trim();
      }
      if (t) nextDrafts[p.id] = t;
    });
    setDrafts(nextDrafts);
  };

  const handleSave = () => {
    if (!changedItems.length) return;
    setLastBackup(changedItems.map((i) => ({ id: i.id, title: i.oldTitle })));
    setShowBanner(false);
    submit({ items: JSON.stringify(changedItems), isUndo: "false" }, { method: "post" });
  };

  const handleUndo = () => {
    if (!lastBackup.length) return;
    setShowBanner(false);
    submit({ items: JSON.stringify(lastBackup), isUndo: "true" }, { method: "post" });
    setLastBackup([]);
  };

  const handleFilter = (nextStatus = statusFilter) => {
    submit({ q: search, status: nextStatus }, { method: "get" });
  };

  const resetAllDrafts = () => {
    const map = {};
    products.forEach((p) => { map[p.id] = p.title; });
    setDrafts(map);
  };

  return (
    <Page
      title="Quick Title Edit"
      subtitle="Inline product title editing with live SEO length checks"
      primaryAction={{
        content: isSaving ? "Saving..." : `Save ${changedItems.length} Change(s)`,
        onAction: handleSave,
        loading: isSaving,
        disabled: changedItems.length === 0,
      }}
      secondaryActions={[
        ...(lastBackup.length > 0
          ? [{ content: "Undo Last Save", onAction: handleUndo }]
          : []),
        ...(changedItems.length > 0
          ? [{ content: "Discard Edits", onAction: resetAllDrafts }]
          : []),
      ]}
    >
      <BlockStack gap="400">
        {showBanner && actionData?.ok && (
          <Banner
            title={
              actionData.isUndo
                ? `Reverted ${actionData.updated} product title(s)`
                : `Saved ${actionData.updated} product title(s)`
            }
            tone="success"
            onDismiss={() => setShowBanner(false)}
          />
        )}
        {showBanner && actionData?.ok === false && (
          <Banner
            title={`Save finished with ${actionData.failed || 0} issue(s)`}
            tone="critical"
            onDismiss={() => setShowBanner(false)}
          >
            <p>{actionData.error}</p>
          </Banner>
        )}

        {/* 顶部统计与切换工具栏 */}
        <Card padding="0">
          <Tabs
            tabs={[
              { id: "inline", content: `Inline Edit (${products.length})` },
              { id: "tools", content: "Smart Format Tools" },
            ]}
            selected={tab}
            onSelect={setTab}
          >
            <Box padding="400">
              {tab === 0 ? (
                <InlineStack gap="300" align="space-between" blockAlign="center" wrap>
                  <InlineStack gap="200" blockAlign="center">
                    <Box minWidth="240px">
                      <TextField
                        label="Search"
                        labelHidden
                        value={search}
                        onChange={setSearch}
                        placeholder="Filter by product title..."
                        autoComplete="off"
                      />
                    </Box>
                    <Select
                      label="Status"
                      labelHidden
                      options={[
                        { label: "All statuses", value: "ALL" },
                        { label: "Active only", value: "ACTIVE" },
                        { label: "Draft only", value: "DRAFT" },
                      ]}
                      value={statusFilter}
                      onChange={(val) => {
                        setStatusFilter(val);
                        handleFilter(val);
                      }}
                    />
                    <Button onClick={() => handleFilter()}>Search</Button>
                  </InlineStack>
                  <InlineStack gap="200">
                    <Badge tone="info">{changedItems.length} edited</Badge>
                    <Badge tone={overSeoCount > 0 ? "warning" : "success"}>
                      {overSeoCount} over 70 chars (SEO)
                    </Badge>
                  </InlineStack>
                </InlineStack>
              ) : (
                <InlineStack gap="300" blockAlign="end" wrap>
                  <Box minWidth="230px">
                    <Select
                      label="Quick format action"
                      options={[
                        { label: "Clean extra spaces & symbols", value: "clean" },
                        { label: "Append Vendor (Title - Vendor)", value: "append_vendor" },
                        { label: "Prepend Vendor (Vendor - Title)", value: "prepend_vendor" },
                        { label: "Truncate to max SEO length", value: "truncate" },
                        { label: "Remove specific text", value: "remove_word" },
                      ]}
                      value={tool}
                      onChange={setTool}
                    />
                  </Box>
                  {tool === "truncate" && (
                    <Box width="120px">
                      <TextField
                        label="Max chars"
                        type="number"
                        value={maxLen}
                        onChange={setMaxLen}
                        autoComplete="off"
                      />
                    </Box>
                  )}
                  {tool === "remove_word" && (
                    <Box minWidth="200px">
                      <TextField
                        label="Text to remove"
                        value={toolValue}
                        onChange={setToolValue}
                        placeholder="e.g. [Promo]"
                        autoComplete="off"
                      />
                    </Box>
                  )}
                  <Button variant="primary" onClick={applySmartTool}>
                    Preview in List
                  </Button>
                </InlineStack>
              )}
            </Box>
          </Tabs>
        </Card>

        {/* 商品逐行快速编辑表格 */}
        <Card>
          <BlockStack gap="300">
            {products.length === 0 ? (
              <Text as="p" tone="subdued">No matching products found.</Text>
            ) : (
              products.map((p, idx) => {
                const val = drafts[p.id] ?? p.title;
                const isModified = val.trim() !== p.title;
                const len = val.length;
                return (
                  <BlockStack key={p.id} gap="300">
                    {idx > 0 && <Divider />}
                    <InlineStack gap="300" blockAlign="center" wrap={false}>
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
                            onChange={(v) => setDrafts((prev) => ({ ...prev, [p.id]: v }))}
                            autoComplete="off"
                          />
                          <InlineStack gap="200" align="space-between" blockAlign="center">
                            <InlineStack gap="200">
                              {p.vendor && (
                                <Text as="span" variant="bodySm" tone="subdued">
                                  Vendor: {p.vendor}
                                </Text>
                              )}
                              <Badge tone={len > 70 ? "warning" : "success"}>
                                {len} chars
                              </Badge>
                              {isModified && <Badge tone="attention">Modified</Badge>}
                            </InlineStack>
                            {isModified && (
                              <Button
                                size="slim"
                                variant="plain"
                                onClick={() =>
                                  setDrafts((prev) => ({ ...prev, [p.id]: p.title }))
                                }
                              >
                                Reset
                              </Button>
                            )}
                          </InlineStack>
                        </BlockStack>
                      </Box>
                    </InlineStack>
                  </BlockStack>
                );
              })
            )}
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}
