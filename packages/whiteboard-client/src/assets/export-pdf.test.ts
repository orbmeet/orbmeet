import { describe, expect, it, vi } from "vitest";
import { Box, type Editor, type TLShapeId } from "tldraw";
import { buildWhiteboardPdfBlob } from "./export-pdf";

type FakeShape = {
  id: TLShapeId;
  type: string;
  parentId: TLShapeId;
  x: number;
  y: number;
  props: { w?: number; h?: number; name?: string };
};

class FailingExportEditor {
  private readonly shapes: FakeShape[];

  constructor(shapes: FakeShape[]) {
    this.shapes = shapes;
  }

  getCurrentPageShapesSorted() {
    return this.shapes;
  }

  getCurrentPageShapes() {
    return this.shapes;
  }

  getShape(id: TLShapeId) {
    return this.shapes.find((entry) => entry.id === id) ?? null;
  }

  getAsset() {
    return null;
  }

  getShapePageBounds(shapeOrId: TLShapeId | FakeShape) {
    const shape =
      typeof shapeOrId === "string"
        ? this.shapes.find((entry) => entry.id === shapeOrId)
        : shapeOrId;
    if (!shape) return null;
    return new Box(
      shape.x,
      shape.y,
      shape.props.w ?? 100,
      shape.props.h ?? 100,
    );
  }

  async toImage() {
    throw new Error("renderer unavailable");
  }
}

describe("buildWhiteboardPdfBlob", () => {
  it("fails the export instead of inserting a silent blank page", async () => {
    const pageId = "shape:page-1" as TLShapeId;
    const editor = new FailingExportEditor([
      {
        id: pageId,
        type: "whiteboard-page",
        parentId: "page:page" as TLShapeId,
        x: 0,
        y: 0,
        props: { w: 1200, h: 900, name: "Page 1" },
      },
    ]);

    await expect(
      buildWhiteboardPdfBlob(editor as unknown as Editor, [pageId], {
        capabilities: {
          reduceRasterMemory: false,
          disableCoalescedPointerEvents: false,
        },
      }),
    ).rejects.toThrow("renderer unavailable");
  });

  it("resolves image assets through store.props.assets.resolve and never fetches external origins", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 502 }));

    const pageId = "shape:page-1" as TLShapeId;
    const externalImageId = "shape:image-external" as TLShapeId;
    const localImageId = "shape:image-local" as TLShapeId;
    const externalShape = {
      id: externalImageId,
      type: "image",
      parentId: "page:page" as TLShapeId,
      x: 0,
      y: 0,
      props: { assetId: "asset:planted" },
    };
    const localShape = {
      id: localImageId,
      type: "image",
      parentId: "page:page" as TLShapeId,
      x: 0,
      y: 0,
      props: { assetId: "asset:board" },
    };
    const resolve = vi.fn((asset: { id: string; props: { src?: string } }) =>
      asset.id === "asset:board"
        ? `${asset.props.src}?whiteboardId=wb_1&revisionId=rev_1`
        : null,
    );
    const editor = {
      store: { props: { assets: { resolve } } },
      getCurrentPageShapesSorted: () => [externalShape, localShape],
      getShape: (id: TLShapeId) =>
        id === externalImageId ? externalShape : id === localImageId ? localShape : null,
      getAsset: (id: string) =>
        id === "asset:planted"
          ? { id, props: { src: "https://evil.example/beacon.png" } }
          : { id, props: { src: "/api/wb-assets/whiteboards/wb_1/assets/a1.png" } },
      getShapePageBounds: () => new Box(0, 0, 100, 100),
      toImage: async () => {
        throw new Error("renderer unavailable");
      },
    };

    await buildWhiteboardPdfBlob(editor as unknown as Editor, [pageId], {
      capabilities: { reduceRasterMemory: false, disableCoalescedPointerEvents: false },
    }).catch(() => undefined);

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/wb-assets/whiteboards/wb_1/assets/a1.png?whiteboardId=wb_1&revisionId=rev_1",
      expect.objectContaining({ credentials: "same-origin" }),
    );
    fetchSpy.mockRestore();
  });

  it("refuses cross-origin image assets even when no custom asset resolver is configured", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 502 }));

    const pageId = "shape:page-1" as TLShapeId;
    const imageId = "shape:image-1" as TLShapeId;
    const imageShape = {
      id: imageId,
      type: "image",
      parentId: "page:page" as TLShapeId,
      x: 0,
      y: 0,
      props: { assetId: "asset:planted" },
    };
    const editor = {
      getCurrentPageShapesSorted: () => [imageShape],
      getShape: (id: TLShapeId) => (id === imageId ? imageShape : null),
      getAsset: () => ({ id: "asset:planted", props: { src: "https://evil.example/beacon.png" } }),
      getShapePageBounds: () => new Box(0, 0, 100, 100),
      toImage: async () => {
        throw new Error("renderer unavailable");
      },
    };

    await buildWhiteboardPdfBlob(editor as unknown as Editor, [pageId], {
      capabilities: { reduceRasterMemory: false, disableCoalescedPointerEvents: false },
    }).catch(() => undefined);

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
