import {
	ScribbleOverlayUtil,
	CollaboratorScribbleOverlayUtil,
	type TLScribbleOverlay,
	type TLCollaboratorScribbleOverlay,
} from "tldraw";
import type { TLScribble } from "@tldraw/tlschema";

interface LaserCacheEntry {
	len: number;
	lastX: number;
	lastY: number;
	zoom: number;
	state: TLScribble["state"];
	glowPath: Path2D;
}

const MAX_CACHE = 500;

function evictOldest<K, V>(cache: Map<K, V>): void {
	const evictCount = Math.floor(cache.size / 2);
	let i = 0;
	for (const key of cache.keys()) {
		if (i >= evictCount) break;
		cache.delete(key);
		i++;
	}
}

/** Build a smooth centerline Path2D from raw scribble points using quadratic Bezier interpolation. */
export function buildSmoothLaserPath(pts: Array<{ x: number; y: number }>): Path2D {
	const len = pts.length;
	if (len === 0) return new Path2D();
	if (len === 1) return new Path2D(`M${pts[0].x},${pts[0].y} L${pts[0].x},${pts[0].y}`);
	if (len === 2) return new Path2D(`M${pts[0].x},${pts[0].y} L${pts[1].x},${pts[1].y}`);

	let d = `M${pts[0].x},${pts[0].y} `;
	d += `Q${pts[1].x},${pts[1].y} ${(pts[1].x + pts[2].x) / 2},${(pts[1].y + pts[2].y) / 2} `;

	if (len > 3) {
		d += "T";
		for (let i = 2; i < len - 2; i++) {
			d += `${(pts[i].x + pts[i + 1].x) / 2},${(pts[i].y + pts[i + 1].y) / 2} `;
		}
		d += `${(pts[len - 2].x + pts[len - 1].x) / 2},${(pts[len - 2].y + pts[len - 1].y) / 2} `;
	}

	d += `L${pts[len - 1].x},${pts[len - 1].y}`;
	return new Path2D(d);
}

/** Render a laser pointer as a layered neon-tube glow. */
export function renderLaserGlow(
	ctx: CanvasRenderingContext2D,
	glowPath: Path2D,
	zoom: number,
	size: number,
	opacity: number,
) {
	ctx.save();
	ctx.globalAlpha = opacity;
	ctx.lineCap = "round";
	ctx.lineJoin = "round";

	const passes: ReadonlyArray<readonly [number, string]> = [
		[6.0, "rgba(255, 32, 12, 0.14)"],
		[4.6, "rgba(255, 36, 15, 0.22)"],
		[3.5, "rgba(255, 42, 20, 0.34)"],
		[2.6, "rgba(255, 48, 24, 0.55)"],
		[1.85, "rgba(255, 52, 28, 0.97)"],
		[1.35, "rgba(255, 70, 45, 0.94)"],
		[0.58, "rgba(255, 255, 254, 1.0)"],
		[0.22, "rgba(255, 255, 255, 1.0)"],
	];
	for (const [scale, strokeStyle] of passes) {
		ctx.lineWidth = (size * scale) / zoom;
		ctx.strokeStyle = strokeStyle;
		ctx.stroke(glowPath);
	}

	ctx.restore();
}

export class ScribblePathHelper {
	private readonly _laserCache = new Map<string, LaserCacheEntry>();

	getGlowPath(scribble: TLScribble, zoom: number): Path2D | null {
		const ptsLen = scribble.points.length;
		if (!ptsLen) return null;

		const last = scribble.points[ptsLen - 1];
		const cached = this._laserCache.get(scribble.id);
		if (
			cached &&
			cached.len === ptsLen &&
			cached.lastX === last.x &&
			cached.lastY === last.y &&
			cached.zoom === zoom &&
			cached.state === scribble.state
		) {
			return cached.glowPath;
		}

		const glowPath = buildSmoothLaserPath(scribble.points);
		this._laserCache.delete(scribble.id);
		this._laserCache.set(scribble.id, {
			len: ptsLen,
			lastX: last.x,
			lastY: last.y,
			zoom,
			state: scribble.state,
			glowPath,
		});
		if (this._laserCache.size > MAX_CACHE) evictOldest(this._laserCache);
		return glowPath;
	}
}

/**
 * Adds a neon glow effect to laser-pointer scribbles while delegating every
 * non-laser scribble (eraser, lasso) directly to tldraw's built-in renderer.
 */
export class GlowLaserOverlayUtil extends ScribbleOverlayUtil {
	static override type = "scribble" as const;

	private readonly _helper = new ScribblePathHelper();

	override render(ctx: CanvasRenderingContext2D, overlays: TLScribbleOverlay[]): void {
		const zoom = this.editor.getZoomLevel();
		const nonLaser: TLScribbleOverlay[] = [];

		for (const overlay of overlays) {
			const { scribble } = overlay.props;
			if (!scribble.points.length) continue;
			if (scribble.color === "laser") {
				const glowPath = this._helper.getGlowPath(scribble, zoom);
				if (glowPath) renderLaserGlow(ctx, glowPath, zoom, scribble.size, scribble.opacity);
			} else {
				nonLaser.push(overlay);
			}
		}

		if (nonLaser.length > 0) super.render(ctx, nonLaser);
	}
}

export class GlowCollaboratorLaserOverlayUtil extends CollaboratorScribbleOverlayUtil {
	static override type = "collaborator_scribble" as const;

	private readonly _helper = new ScribblePathHelper();

	override render(ctx: CanvasRenderingContext2D, overlays: TLCollaboratorScribbleOverlay[]): void {
		const zoom = this.editor.getZoomLevel();
		const nonLaser: TLCollaboratorScribbleOverlay[] = [];

		for (const overlay of overlays) {
			const { scribble } = overlay.props;
			if (!scribble.points.length) continue;
			if (scribble.color === "laser") {
				const glowPath = this._helper.getGlowPath(scribble, zoom);
				if (glowPath) renderLaserGlow(ctx, glowPath, zoom, scribble.size, scribble.opacity);
			} else {
				nonLaser.push(overlay);
			}
		}

		if (nonLaser.length > 0) super.render(ctx, nonLaser);
	}
}
