"""Pillow inspection and production helpers."""
from collections import Counter
from io import BytesIO

from PIL import Image, ImageEnhance, ImageFilter, ImageOps, ImageStat

from core import SRC, OUT, ToolError, array, choice, field, integer, number, obj, written

SRC_IMAGE = "tiles.png"
SIDE = integer(1, 4096)
SIZE = {"width": SIDE, "height": SIDE}
RGB = array(integer(0,255), 3, 3)
R = Image.Resampling.LANCZOS


def load(w, name):
    with Image.open(BytesIO(w.read(name))) as original:
        original.load()
        image = original.copy()
        image.format = original.format
    return image


def canvas(w, a):
    options=a["grid"]
    rows, columns=options["rows"],options["columns"]
    width, height=options["width"],options["height"]
    if len(a["sources"]) > rows*columns or width*columns*height*rows > 24_000_000:
        raise ToolError("Contact sheet dimensions or source count exceed the grid")
    bg=tuple(options["background"])
    image=Image.new("RGB",(width*columns,height*rows),bg)
    for index,source in enumerate(a["sources"]):
        tile=ImageOps.pad(load(w,source).convert("RGB"),(width,height),method=R,color=bg)
        image.paste(tile,((index%columns)*width,(index//columns)*height))
    return w.write(a["out"],lambda p:image.save(p))


def composite(w,a):
    base=load(w,a["src"]).convert("RGBA")
    overlay=load(w,a["overlay"]).convert("RGBA")
    keep=a["placement"]
    if keep["opacity"]!=1:
        overlay.putalpha(overlay.getchannel("A").point(lambda value: round(value*keep["opacity"])))
    base.alpha_composite(overlay,(keep["x"],keep["y"]))
    return w.write(a["out"],lambda p:base.save(p))


def register_image(c):
    def common(key,desc,function,expected,fields=None,example=None):
        contract=fields or {}
        def run(w,a):
            return {"value":function(load(w,a["src"]),a)}
        check=(lambda r,w:expected(r["value"])) if callable(expected) else field("value",expected)
        c.add("image."+key,desc,{"src":SRC,**contract},run,{"src":SRC_IMAGE,**(example or {})},check)

    def inspect(w, a):
        image = load(w, a["src"])
        report = a.get("report", "summary")
        metadata = {"dimensions": list(image.size), "codec": [image.format, image.mode]}
        if report == "summary":
            return metadata
        if report in metadata:
            return {"value": metadata[report]}
        if report == "exif":
            return {"value": {str(key): str(value)[:120] for key, value in image.getexif().items()}}
        alpha = image.convert("RGBA").getchannel("A")
        if report == "alpha_bounds":
            return {"value": list(alpha.getbbox() or ())}
        coverage = round(sum(alpha.histogram()[1:]) / (image.width * image.height), 4)
        if report == "alpha_coverage":
            return {"value": coverage}
        return {"alpha_bounds": list(alpha.getbbox() or ()), "alpha_coverage": coverage}

    image_report = {
        **choice("summary", "dimensions", "codec", "exif", "alpha", "alpha_bounds", "alpha_coverage"),
        "default": "summary",
        "description": "Summary gives raster width, height, format and color mode. Alpha gives visible bounds and coverage.",
    }
    c.add("image.inspect",
          "Inspect dimensions, format, color mode, EXIF tags and transparency in a local image. "
          "Select a single report, the summary, or both nontransparent pixel bounds and coverage.",
          {"src": SRC, "report": image_report}, inspect, {"src": SRC_IMAGE}, field("dimensions", [96, 64]),
          required=["src"])
    common("mean_color","Compute mean red, green and blue intensity",lambda i,a:[round(v,2) for v in ImageStat.Stat(i.convert("RGB")).mean],lambda x:len(x)==3 and x[0]>0)
    common("color_palette","Extract most common RGB colors and their pixel counts",
           lambda i,a:[[list(rgb),n] for rgb,n in Counter(i.convert("RGB").getdata()).most_common(a["count"])],
           lambda x:x[0][1]>0,{"count":integer(1,20)},{"count":3})
    common("pixel","Inspect RGBA values at a given pixel",
           lambda i,a:list(i.convert("RGBA").getpixel((a["x"],a["y"]))),[0,0,0,0],
           {"x":integer(),"y":integer()},{"x":0,"y":0})
    common("sharpness","Estimate edge contrast as standard deviation of Laplacian response",
           lambda i,a:round(ImageStat.Stat(i.convert("L").filter(ImageFilter.Kernel((3,3),[0,1,0,1,-4,1,0,1,0],scale=1,offset=128))).stddev[0],2),
           lambda x:x>1)

    def transform(key,desc,fields,example,fn,size=None,suffix=".png"):
        out="i_"+key+suffix
        def run(w,a):
            image=fn(load(w,a["src"]),a)
            return w.write(a["out"],lambda p:image.save(p))
        def size_ok(p):
            with Image.open(p) as made:
                made.verify()
            if size:
                with Image.open(p) as made:
                    return made.size==size
            return True
        c.add("image."+key,desc,{"src":SRC,"out":OUT,**fields},run,{"src":SRC_IMAGE,"out":out,**example},written(out,size_ok))

    transform("resize_exact","Resize to a target width and height",SIZE,{"width":48,"height":32},
              lambda i,a:i.resize((a["width"],a["height"]),R),(48,32))
    transform("thumbnail","Fit inside a raster limit while preserving aspect ratio",SIZE,{"width":48,"height":45},
              lambda i,a:ImageOps.contain(i,(a["width"],a["height"]),R),(48,32))
    transform("cover_crop","Fill an output aspect ratio with a centered crop",SIZE,{"width":32,"height":32},
              lambda i,a:ImageOps.fit(i,(a["width"],a["height"]),R),(32,32))
    transform("letterbox","Pad to the given size with a solid background",
              {"layout":obj({**SIZE,"background":RGB})},{"layout":{"width":80,"height":80,"background":[16,20,24]}},
              lambda i,a:ImageOps.pad(i.convert("RGB"),(a["layout"]["width"],a["layout"]["height"]),method=R,color=tuple(a["layout"]["background"])),(80,80))
    rect=obj({"x":integer(),"y":integer(),**SIZE})
    transform("crop_rect","Crop a pixel rectangle from an image",{"rect":rect},{"rect":{"x":8,"y":8,"width":40,"height":32}},
              lambda i,a:i.crop((a["rect"]["x"],a["rect"]["y"],a["rect"]["x"]+a["rect"]["width"],a["rect"]["y"]+a["rect"]["height"])),(40,32))
    transform("crop_alpha","Crop to the nontransparent pixel bounds",{}, {},
              lambda i,a:i.crop(i.convert("RGBA").getchannel("A").getbbox() or (0,0,i.width,i.height)),(80,48))
    transform("rotate","Rotate arbitrary degrees and enlarge canvas to retain corners",
              {"degrees":number(-360,360)},{"degrees":25},lambda i,a:i.rotate(a["degrees"],Image.Resampling.BICUBIC,expand=True))
    transform("mirror","Flip the raster left to right or top to bottom",
              {"axis":choice("horizontal","vertical")},{"axis":"horizontal"},
              lambda i,a:(ImageOps.mirror if a["axis"]=="horizontal" else ImageOps.flip)(i),(96,64))
    transform("orient_exif","Apply the camera orientation tag to physical pixels",{}, {},
              lambda i,a:ImageOps.exif_transpose(i),(96,64))
    transform("grayscale","Convert image to a grayscale luminance channel",{}, {},lambda i,a:i.convert("L"),(96,64))
    transform("extract_alpha","Save the opacity channel as a grayscale mask",{}, {},
              lambda i,a:i.convert("RGBA").getchannel("A"),(96,64))
    transform("flatten_alpha","Composite transparency over an opaque RGB background",{"rgb":RGB},{"rgb":[250,250,250]},
              lambda i,a:Image.alpha_composite(Image.new("RGBA",i.size,tuple(a["rgb"])+(255,)),i.convert("RGBA")).convert("RGB"),(96,64))
    transform("autocontrast","Expand image contrast from its luminance histogram",
              {"clip_percent":number(0,30)},{"clip_percent":1},lambda i,a:ImageOps.autocontrast(i.convert("RGB"),cutoff=a["clip_percent"]))
    transform("equalize","Equalize per-channel histogram for a comparison image",{}, {},
              lambda i,a:ImageOps.equalize(i.convert("RGB")))
    transform("adjust_brightness","Scale image brightness by a numeric factor",{"factor":number(0,4)},{"factor":1.2},
              lambda i,a:ImageEnhance.Brightness(i).enhance(a["factor"]))
    transform("adjust_saturation","Scale image color saturation by a numeric factor",{"factor":number(0,4)},{"factor":0.5},
              lambda i,a:ImageEnhance.Color(i).enhance(a["factor"]))
    transform("unsharp_mask","Sharpen edges with Gaussian radius, percent and threshold",
              {"mask":obj({"radius":number(0.1,10),"percent":integer(1,500),"threshold":integer(0,255)})},
              {"mask":{"radius":2,"percent":120,"threshold":3}},
              lambda i,a:i.convert("RGB").filter(ImageFilter.UnsharpMask(**a["mask"])))
    transform("blur","Apply Gaussian blur with a radius in pixels",{"radius":number(0.1,100)},{"radius":2},
              lambda i,a:i.filter(ImageFilter.GaussianBlur(a["radius"])))
    transform("threshold_mask","Create a binary mask using a luminance threshold",{"level":integer(1,255)},{"level":120},
              lambda i,a:i.convert("L").point(lambda p:255 if p>=a["level"] else 0,mode="1"))
    transform("edge_map","Produce an image of intensity edges for visual inspection",{}, {},
              lambda i,a:i.convert("L").filter(ImageFilter.FIND_EDGES))
    transform("quantize_palette","Reduce truecolor to an indexed palette",{"colors":integer(2,256)},{"colors":8},
              lambda i,a:i.convert("RGB").quantize(a["colors"]))
    c.add("image.contact_sheet","Assemble existing images into a fixed tile grid with margins and background",
          {"sources":array(SRC,1,64),"grid":obj({"rows":integer(1,8),"columns":integer(1,8),**SIZE,"background":RGB}),"out":OUT},
          canvas,{"sources":[SRC_IMAGE,SRC_IMAGE],"grid":{"rows":1,"columns":2,"width":64,"height":64,"background":[0,0,0]},"out":"i_canvas.png"},
          written("i_canvas.png",lambda p:Image.open(p).size==(128,64)))
    c.add("image.composite","Overlay one raster at a pixel offset with independent opacity",
          {"src":SRC,"overlay":SRC,"placement":obj({"x":integer(),"y":integer(),"opacity":number(0,1)}),"out":OUT},
          composite,{"src":SRC_IMAGE,"overlay":SRC_IMAGE,"placement":{"x":8,"y":8,"opacity":0.5},"out":"i_composite.png"},
          written("i_composite.png"))
