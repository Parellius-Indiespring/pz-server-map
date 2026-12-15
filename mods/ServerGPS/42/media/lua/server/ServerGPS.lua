-- ServerGPS: writes online player positions to servergps/players.json
-- for a self-hosted live map. Server-only; does nothing on clients.
-- Current Build 42 (seen on 42.23) puts it in Zomboid/mod_storage/servergps/servergps/players.json;
-- older builds used Zomboid/Lua/servergps/players.json.
--
-- Schema (v1):
-- {"v":1,"session":"<server start ms>","server":"<name>","t":<ms>,"interval":<ms>,
--  "players":[{"user":"..","name":"..","x":1.23,"y":4.56,"z":0,"fx":0.707,"fy":-0.707,
--              "dead":false,"admin":false,"role":"user","faction":"..","vehicle":false}]}
--
-- Kahlua has no file rename, so the write cannot be atomic: readers must
-- tolerate a partially written file and retry (the map service does).

if not isServer() then return end

ServerGPS = ServerGPS or {}
local G = ServerGPS

G.SCHEMA = 1
G.FILE = "servergps/players.json"
G.session = G.session or tostring(getTimestampMs())
G.lastWrite = 0
G.backoffUntil = 0
G.failures = 0
G.lastLog = 0

local function log(msg, force)
    local now = getTimestampMs()
    if force then
        print("[ServerGPS] " .. tostring(msg))
    elseif now - G.lastLog >= 60000 then
        G.lastLog = now
        print("[ServerGPS] " .. tostring(msg))
    end
end

local function opt(name, default)
    local sv = SandboxVars and SandboxVars.ServerGPS
    if sv == nil or sv[name] == nil then return default end
    return sv[name]
end

-- JSON string escaping: backslash, quote and control characters.
-- Non-ASCII (UTF-8) characters pass through unchanged, which is valid JSON.
local function esc(s)
    s = tostring(s or "")
    s = string.gsub(s, "\\", "\\\\")
    s = string.gsub(s, "\"", "\\\"")
    s = string.gsub(s, "%c", function(c)
        return string.format("\\u%04x", string.byte(c))
    end)
    return s
end

local function num(v, places)
    v = tonumber(v) or 0
    if v ~= v or v == math.huge or v == -math.huge then v = 0 end -- NaN/inf guard
    return string.format("%." .. places .. "f", v)
end

local function bool(b)
    return b and "true" or "false"
end

local function facing(p)
    local ok, fx, fy = pcall(function()
        return p:getForwardDirectionX(), p:getForwardDirectionY()
    end)
    if ok and fx ~= nil and fy ~= nil then return fx, fy end
    ok, fx, fy = pcall(function()
        local d = p:getForwardDirection()
        return d:getX(), d:getY()
    end)
    if ok and fx ~= nil and fy ~= nil then return fx, fy end
    return 0, 0
end

local function roleName(p)
    local ok, n = pcall(function()
        local r = p:getRole()
        return r and r:getName()
    end)
    if ok and n then return tostring(n) end
    return "user"
end

local function isStaff(role)
    local r = string.lower(role or "")
    return r ~= "" and r ~= "user" and r ~= "none"
end

local function isHidden(p)
    local ok, hidden = pcall(function()
        return p:isInvisible() or p:isGhostMode()
    end)
    return ok and hidden
end

local function characterName(p)
    local ok, n = pcall(function()
        local d = p:getDescriptor()
        return d:getForename() .. " " .. d:getSurname()
    end)
    if ok and n and n ~= " " then return n end
    ok, n = pcall(function() return p:getDisplayName() end)
    if ok and n then return n end
    return ""
end

local function factionName(p)
    local ok, n = pcall(function()
        local f = Faction.getPlayerFaction(p)
        return f and f:getName()
    end)
    if ok and n then return n end
    return nil
end

local function playerJson(p, includeFaction)
    local role = roleName(p)
    local fx, fy = facing(p)
    local faction = includeFaction and factionName(p) or nil
    local vehicle = false
    pcall(function() vehicle = p:getVehicle() ~= nil end)
    local dead = false
    pcall(function() dead = p:isDead() end)

    local parts = {
        "{\"user\":\"", esc(p:getUsername()), "\"",
        ",\"name\":\"", esc(characterName(p)), "\"",
        ",\"x\":", num(p:getX(), 2),
        ",\"y\":", num(p:getY(), 2),
        ",\"z\":", tostring(math.floor((tonumber(p:getZ()) or 0) + 0.5)),
        ",\"fx\":", num(fx, 3),
        ",\"fy\":", num(fy, 3),
        ",\"dead\":", bool(dead),
        ",\"admin\":", bool(isStaff(role)),
        ",\"role\":\"", esc(role), "\"",
        ",\"faction\":", faction and ("\"" .. esc(faction) .. "\"") or "null",
        ",\"vehicle\":", bool(vehicle),
        "}",
    }
    return table.concat(parts), role
end

function G.snapshot(now, interval)
    local hideAdmins = opt("HideAdmins", false)
    local hideInvisible = opt("HideInvisible", true)
    local includeFaction = opt("IncludeFactions", true)

    local entries = {}
    local list = getOnlinePlayers()
    local count = list and list:size() or 0
    for i = 0, count - 1 do
        local p = list:get(i)
        if p then
            local ok, json, role = pcall(playerJson, p, includeFaction)
            if ok then
                local skip = (hideAdmins and isStaff(role)) or (hideInvisible and isHidden(p))
                if not skip then entries[#entries + 1] = json end
            else
                log("skipped a player: " .. tostring(json))
            end
        end
    end

    local serverName = ""
    pcall(function() serverName = getServerName() end)

    return table.concat({
        "{\"v\":", tostring(G.SCHEMA),
        ",\"session\":\"", esc(G.session), "\"",
        ",\"server\":\"", esc(serverName), "\"",
        ",\"t\":", string.format("%.0f", now),
        ",\"interval\":", tostring(interval),
        ",\"players\":[", table.concat(entries, ","), "]}\n",
    })
end

function G.write(text)
    local w = getFileWriter(G.FILE, true, false)
    if not w then error("getFileWriter returned nil for " .. G.FILE) end
    w:write(text)
    w:close()
end

local function onTick()
    if not opt("Enabled", true) then return end
    local now = getTimestampMs()
    if now < G.backoffUntil then return end
    local seconds = math.max(1, math.min(10, tonumber(opt("Interval", 1)) or 1))
    local interval = seconds * 1000
    if now - G.lastWrite < interval then return end
    G.lastWrite = now

    local ok, err = pcall(function() G.write(G.snapshot(now, interval)) end)
    if ok then
        if G.failures > 0 then log("recovered after " .. G.failures .. " failures", true) end
        G.failures = 0
    else
        G.failures = G.failures + 1
        G.backoffUntil = now + math.min(60000, 1000 * (2 ^ math.min(G.failures, 6)))
        log("write failed (" .. G.failures .. "): " .. tostring(err))
    end
end

Events.OnTick.Add(onTick)
log("loaded; session " .. G.session .. ", writing " .. G.FILE .. " (Zomboid/mod_storage/servergps/ on current Build 42)", true)
