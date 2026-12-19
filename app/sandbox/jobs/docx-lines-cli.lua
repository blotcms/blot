-- `pandoc lua docx-lines-cli.lua <file.docx>`: joins the lines Word shows
-- together in the file, in place (see ./docx-lines.lua), for ./pandoc.js
local here = arg[0]:match("^(.*)/[^/]*$") or "."
local lines = dofile(here .. "/docx-lines.lua")

local name = arg[1]
local f = assert(io.open(name, "rb"))
local document = f:read("a")
f:close()

local tightened = lines.tighten(document)
if tightened ~= document then
  f = assert(io.open(name, "wb"))
  f:write(tightened)
  f:close()
end
