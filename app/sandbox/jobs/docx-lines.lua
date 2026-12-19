-- Keeps the lines of a poem together when a Word document is converted.
--
-- Pandoc's docx reader turns every paragraph into a <p> and drops paragraph
-- spacing, so a poem typed with the Enter key, which Word shows as lines with no
-- gap between them, comes out as paragraphs the theme spaces apart. Before
-- pandoc reads the document, this joins each run of paragraphs Word shows
-- without a gap into one paragraph, with a line break (<w:br/>) between them,
-- as Shift+Enter makes, which pandoc already turns into a <br>.
--
-- Only paragraphs that are plain short lines are joined, so ordinary prose is
-- left alone: a paragraph is a line when it is up to MAX_LINE characters, has
-- no first-line indent, is not a heading, a list item, a bold title, a page
-- break, a picture, a field or a tracked change, and the one after it has the
-- same style and nothing between them (spacing before or after, Word's "don't
-- add space between paragraphs of the same style"). It is used by the job's
-- worker (./pandoc-worker.lua) and, through ./docx-lines-cli.lua, by pandoc
-- itself in ./pandoc.js, so both join the same lines.

local M = {}

local MAX_LINE = 100
local MAX_STYLES = 2000
-- Most lines joined into one paragraph, and the largest document.xml looked at
-- (a bigger one is left as it is), so the step cannot run long
local MAX_GROUP = 500
local MAX_XML = 8 * 1024 * 1024

local function attr(tag, name)
  return tag:match("w:" .. name .. '="([^"]*)"')
end

local function is_on(tag)
  if not tag then return false end
  local value = attr(tag, "val")
  return value == nil or not (value == "0" or value == "false" or value == "off")
end

-- The document's styles: { id = { based, ppr } } and the default paragraph
-- style and docDefaults' paragraph properties
local function read_styles(xml)
  local styles, default = {}, nil
  local count = 0
  if not xml then return styles, nil, "" end
  local defaults = xml:match("<w:pPrDefault>(.-)</w:pPrDefault>") or ""
  for opening, body in xml:gmatch("(<w:style [^>]*>)(.-)</w:style>") do
    count = count + 1
    if count > MAX_STYLES then break end
    local kind = attr(opening, "type")
    local id = attr(opening, "styleId")
    if id and (kind == "paragraph" or kind == "character") then
      local based = body:match("<w:basedOn [^>]*>")
      styles[id] = {
        based = based and attr(based, "val"),
        ppr = body:match("<w:pPr>(.-)</w:pPr>") or "",
        rpr = (body:gsub("<w:pPr>.-</w:pPr>", "", 1)):match("<w:rPr>(.-)</w:rPr>") or "",
        name = (body:match('<w:name w:val="([^"]*)"') or ""):lower(),
      }
      if kind == "paragraph"
        and (attr(opening, "default") == "1" or attr(opening, "default") == "true") then
        default = id
      end
    end
  end
  return styles, default, defaults
end

-- A paragraph's properties as a list, most specific first: its own, then its
-- style's, that style's parent's and so on, then the defaults
local function chain(ppr, style_id, styles, defaults)
  local list = { ppr }
  local seen = {}
  while style_id and styles[style_id] and not seen[style_id] do
    seen[style_id] = true
    list[#list + 1] = styles[style_id].ppr
    style_id = styles[style_id].based
  end
  list[#list + 1] = defaults
  return list
end

-- The first value of a property's attribute along the chain
local function lookup(list, tag, name)
  for _, ppr in ipairs(list) do
    local element = ppr:match("(<w:" .. tag .. "[ />][^>]*>?)")
    if element then
      -- An element without the attribute leaves it to the next in the chain
      if not name then return element end
      local value = attr(element, name)
      if value ~= nil then return value end
    end
  end
  return nil
end

local function gap(list, side)
  local auto = lookup(list, "spacing", side .. "Autospacing")
  if auto == "1" or auto == "true" then return 1 end
  for _, key in ipairs({ side, side .. "Lines" }) do
    local value = tonumber(lookup(list, "spacing", key))
    if value and value ~= 0 then return value end
    if value == 0 then return 0 end
  end
  return 0
end

-- Whether a style, or one it is based on, makes text bold (nil: it doesn't say)
local function style_bold(id, styles)
  local seen = {}
  while id and styles[id] and not seen[id] do
    seen[id] = true
    local b = styles[id].rpr:match("<w:b[ />][^>]*>?")
    if b then return is_on(b) end
    id = styles[id].based
  end
  return nil
end

local function text_of(body)
  local parts = {}
  -- One pass, so text keeps its order (<w:t>, <w:t xml:space=...>, not <w:tab/>)
  for text in body:gmatch("<w:t%f[ >][^>]*>([^<]*)</w:t>") do
    parts[#parts + 1] = text
  end
  return table.concat(parts)
end

local ENTITIES = { amp = "&", lt = "<", gt = ">", quot = '"', apos = "'" }

-- The characters of the text, with each entity (&amp;, &#8217;) counted as one
local function decode(text)
  return (text:gsub("&(#?%w+);", function(name)
    if ENTITIES[name] then return ENTITIES[name] end
    local code = name:match("^#x(%x+)$")
    code = code and tonumber(code, 16) or name:match("^#(%d+)$") and tonumber(name:sub(2))
    if code and code > 0 and code <= 0x10FFFF then return utf8.char(code) end
    return nil
  end))
end

local function visible_length(text)
  text = decode(text)
  local trimmed = text:gsub("^%s+", ""):gsub("%s+$", "")
  return utf8.len(trimmed) or #trimmed, trimmed
end

local REFUSED = {
  "<w:sectPr", "<w:drawing", "<w:pict", "<w:object", "<w:txbxContent",
  "<w:fldChar", "<w:fldSimple", "<w:instrText", "<w:ins ", "<w:del ",
  "<w:moveFrom", "<w:moveTo", "<w:pageBreakBefore", "<w:br w:type=",
  "<w:lastRenderedPageBreak", "<w:cr", "<w:sym ", "<m:", "<w:footnoteReference",
  "<w:endnoteReference", "<w:commentReference", "<w:pPrChange",
}

-- What a paragraph is, or nil when it cannot be joined
local function describe(paragraph, styles, default, defaults)
  local ppr = paragraph:match("<w:pPr>(.-)</w:pPr>") or ""
  local body = paragraph:gsub("<w:pPr>.-</w:pPr>", "", 1)
  for _, marker in ipairs(REFUSED) do
    if paragraph:find(marker, 1, true) then return nil end
  end
  local style = ppr:match('<w:pStyle w:val="([^"]*)"') or default
  local list = chain(ppr, style, styles, defaults)

  local id = (style or ""):lower()
  local name = style and styles[style] and styles[style].name or ""
  if id:match("^heading") or id:match("^title") or id:match("^subtitle")
    or id:match("^toc") or id:match("^caption") or id:match("^header")
    or id:match("^footer") or id:match("^list")
    or name:match("^heading") or name:match("^title") or name:match("^subtitle")
    or name:match("^toc") or name:match("^caption") or name:match("^list") then
    return nil
  end
  if lookup(list, "numPr") or lookup(list, "outlineLvl") or lookup(list, "pageBreakBefore") then
    return nil
  end

  for _, name_ in ipairs({ "firstLine", "firstLineChars", "hanging", "hangingChars" }) do
    local value = tonumber(lookup(list, "ind", name_) or "0")
    if value ~= 0 then return nil end
  end

  local length, text = visible_length(text_of(body))
  if length == 0 or length > MAX_LINE then return nil end

  -- bold from end to end is a title, which the converter makes a heading
  local paragraph_bold = style_bold(style, styles)
  local bold, plain = false, false
  for run in body:gmatch("<w:r[ >].-</w:r>") do
    if run:find("<w:t[ >]") and visible_length(text_of(run)) > 0 then
      local rpr = run:match("<w:rPr>(.-)</w:rPr>") or ""
      local b = rpr:match("<w:b[ />][^>]*>")
      local on
      if b then
        on = is_on(b)
      else
        local run_style = rpr:match('<w:rStyle w:val="([^"]*)"')
        on = run_style and style_bold(run_style, styles)
        if on == nil then on = paragraph_bold end
      end
      if on then bold = true else plain = true end
    end
  end
  if bold and not plain then return nil end

  local contextual = lookup(list, "contextualSpacing")
  return {
    style = style or "",
    before = gap(list, "before"),
    after = gap(list, "after"),
    contextual = contextual ~= nil and is_on(contextual),
    ind = ppr:match("<w:ind [^>]*>") or "",
    jc = ppr:match("<w:jc [^>]*>") or "",
    text = text,
  }
end

-- The document's top-level paragraphs: { first, last } positions, with none
-- inside a table or another paragraph's text box
local function top_level(xml)
  local found = {}
  local from = xml:find("<w:body>", 1, true) or xml:find("<w:body ", 1, true) or 1
  local tables, depth, start = 0, 0, nil
  local position = from
  while true do
    local s, e, closing, name = xml:find("<(/?)(w:[A-Za-z]+)[^>]*>", position)
    if not s then break end
    position = e + 1
    local selfclosing = xml:sub(e - 1, e - 1) == "/" and "/" or ""
    if name == "w:tbl" then
      tables = tables + (closing == "/" and -1 or 1)
    elseif name == "w:p" and tables == 0 then
      if closing == "/" then
        depth = depth - 1
        if depth == 0 and start then
          found[#found + 1] = { start, e }
          start = nil
        end
      elseif selfclosing == "/" then
        if depth == 0 then found[#found + 1] = { s, e, empty = true } end
      else
        if depth == 0 then start = s end
        depth = depth + 1
      end
    end
  end
  return found
end

-- The paragraphs from first to last as one: the first's opening tag and
-- properties, then every paragraph's runs with a line break between them
local function joined(xml, paragraphs, first, last)
  local parts = {}
  for j = first, last do
    local text = xml:sub(paragraphs[j][1], paragraphs[j][2])
    local opening, ppr, runs = text:match("^(<w:p[^>]*>)(<w:pPr>.-</w:pPr>)(.*)</w:p>$")
    if not opening then
      opening, runs = text:match("^(<w:p[^>]*>)(.*)</w:p>$")
      ppr = ""
    end
    if j == first then
      parts[#parts + 1] = opening .. ppr
    else
      parts[#parts + 1] = "<w:r><w:br/></w:r>"
    end
    parts[#parts + 1] = runs
  end
  parts[#parts + 1] = "</w:p>"
  return table.concat(parts)
end

-- The document.xml with the lines Word shows together joined
function M.join(xml, styles_xml)
  if type(xml) ~= "string" or #xml > MAX_XML then return xml end
  local styles, default, defaults = read_styles(styles_xml)
  local paragraphs = top_level(xml)
  if #paragraphs < 2 then return xml end

  local info = {}
  local leading = true
  for i, position in ipairs(paragraphs) do
    local text = not position.empty and xml:sub(position[1], position[2]) or nil
    local d = text and describe(text, styles, default, defaults)
    -- the first paragraphs, as long as they read "name: value", are the
    -- document's metadata, which the converter reads one paragraph at a time
    if leading and not position.empty then
      -- whether or not the line could be joined, as it could be too long
      local _, plain = visible_length(text_of(text))
      if plain:match("^[^%s:]+:") then d = nil else leading = false end
    end
    info[i] = d
  end

  -- a paragraph's index range that is joined into one
  local out, cursor, i = {}, 1, 1
  while i <= #paragraphs do
    local d = info[i]
    local last = i
    if d then
      while true do
        local n, e = info[last + 1], info[last]
        if not n then break end
        local between = xml:sub(paragraphs[last][2] + 1, paragraphs[last + 1][1] - 1)
        local same = n.style == e.style
        local spaced = math.max(e.after, n.before) > 0
        if same and (e.contextual or n.contextual) then spaced = false end
        local alike = n.ind == e.ind and n.jc == e.jc
        if not same or not alike or spaced or last - i + 1 >= MAX_GROUP
          or between:find("%S") then break end
        last = last + 1
      end
    end
    if last > i then
      out[#out + 1] = xml:sub(cursor, paragraphs[i][1] - 1)
      out[#out + 1] = joined(xml, paragraphs, i, last)
      cursor = paragraphs[last][2] + 1
    end
    i = last + 1
  end
  out[#out + 1] = xml:sub(cursor)
  return table.concat(out)
end

-- The docx's bytes with the lines joined, or the same bytes when there is
-- nothing to join or they are not a docx pandoc can open
function M.tighten(document)
  local ok, result = pcall(function()
    local archive = pandoc.zip.Archive(document)
    local styles_xml, found = nil, false
    for _, entry in ipairs(archive.entries) do
      if entry.path == "word/styles.xml" then styles_xml = entry:contents() end
    end
    local entries = {}
    for _, entry in ipairs(archive.entries) do
      if entry.path == "word/document.xml" then
        local before = entry:contents()
        local after = M.join(before, styles_xml)
        if after ~= before then
          found = true
          entry = pandoc.zip.Entry(entry.path, after, entry.modtime)
        end
      end
      entries[#entries + 1] = entry
    end
    if not found then return document end
    return pandoc.zip.Archive(entries):bytestring()
  end)
  if ok then return result end
  return document
end

return M
