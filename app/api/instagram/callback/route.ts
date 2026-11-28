import { type NextRequest, NextResponse } from "next/server"
import { getSupabaseServerClient } from "@/lib/supabase-server"
import { GRAPH } from "@/lib/instagram-api"

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams
  const code = searchParams.get("code")
  const error = searchParams.get("error")

  if (error) {
    const redirectUrl = new URL("/", request.url)
    redirectUrl.searchParams.set("error", error)
    return NextResponse.redirect(redirectUrl)
  }

  if (code) {
    const redirectUrl = new URL("/", request.url)
    redirectUrl.searchParams.set("code", code)
    return NextResponse.redirect(redirectUrl)
  }

  return NextResponse.json({ error: "Invalid callback" }, { status: 400 })
}

async function fetchIgProfile(accessToken: string, accountId: string) {
  let username: string | null = null
  let profilePic: string | null = null
  try {
    const res = await fetch(
      `${GRAPH}/${accountId}?fields=id,username,profile_picture_url&access_token=${encodeURIComponent(accessToken)}`,
      { signal: AbortSignal.timeout(8000) },
    )
    const data = await res.json()
    if (res.ok && !data.error) {
      if (data.username) username = data.username
      if (data.profile_picture_url) profilePic = data.profile_picture_url
    } else {
      console.warn("[callback] IG profile fetch warning:", JSON.stringify(data.error || data))
    }
  } catch (e) {
    console.error("[callback] IG profile request failed:", e)
  }
  return { username, profilePic }
}

function buildSessionResponse(
  username: string,
  userId: string,
  profilePic: string | null,
  maxAge: number,
) {
  const response = NextResponse.json({ success: true, username, userId, profilePic })
  response.cookies.set("insta_session", JSON.stringify({ username, userId }), {
    path: "/",
    maxAge,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  })
  return response
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { code, direct } = body as { code?: string; direct?: boolean }
    const supabase = await getSupabaseServerClient()
    const accountId = process.env.INSTAGRAM_ACCOUNT_ID?.trim()

    // Direct single-account login: uses stored Supabase row or INSTAGRAM_ACCESS_TOKEN
    if (direct || !code) {
      const envToken = process.env.INSTAGRAM_ACCESS_TOKEN?.trim()

      // Look up by INSTAGRAM_ACCOUNT_ID if set, otherwise fall back to the first real account row in Supabase
      let existingUser: { id: any; username: string; access_token: string; page_id?: string | null } | null = null
      if (accountId) {
        const { data } = await supabase
          .from("users")
          .select("id, username, access_token, page_id")
          .eq("id", accountId)
          .single()
        existingUser = data
      } else {
        const { data } = await supabase
          .from("users")
          .select("id, username, access_token, page_id")
          .neq("id", "9999999999")
          .limit(1)
          .single()
        existingUser = data
      }

      const rawExistingId =
        typeof existingUser?.id === "number" && !Number.isSafeInteger(existingUser.id)
          ? existingUser.page_id
          : existingUser?.id
      const resolvedAccountId = accountId || (rawExistingId ? String(rawExistingId) : "")
      const accessToken = envToken || existingUser?.access_token

      if (!resolvedAccountId || !accessToken) {
        return NextResponse.json(
          {
            error: "Instagram account is not configured. Set INSTAGRAM_ACCOUNT_ID and INSTAGRAM_ACCESS_TOKEN in .env/Vercel, or insert your row into public.users in Supabase.",
          },
          { status: 404 },
        )
      }

      const profile = await fetchIgProfile(accessToken, resolvedAccountId)
      const username = profile.username || existingUser?.username || `ig_${resolvedAccountId}`
      const maxAge = 60 * 24 * 60 * 60 // 60 days

      // Sync row if env token is provided or row didn't exist yet
      if (envToken || !existingUser) {
        const { error: upsertError } = await supabase.from("users").upsert(
          {
            id: resolvedAccountId,
            username,
            access_token: accessToken,
            token_expires_at: new Date(Date.now() + maxAge * 1000).toISOString(),
            updated_at: new Date().toISOString(),
            business_account_id: resolvedAccountId,
            page_id: resolvedAccountId,
          },
          { onConflict: "id" },
        )
        if (upsertError) throw upsertError
      }

      return buildSessionResponse(username, resolvedAccountId, profile.profilePic, maxAge)
    }

    // Facebook Login for Business (Unified Login) OAuth exchange
    const clientId = process.env.NEXT_PUBLIC_INSTAGRAM_APP_ID || process.env.INSTAGRAM_APP_ID
    const clientSecret = process.env.META_APP_SECRET || process.env.INSTAGRAM_APP_SECRET
    const redirectUri = process.env.NEXT_PUBLIC_INSTAGRAM_REDIRECT_URI

    if (!clientId || !clientSecret || !redirectUri) {
      throw new Error("Missing Env Vars: Check NEXT_PUBLIC_INSTAGRAM_APP_ID, META_APP_SECRET/INSTAGRAM_APP_SECRET, NEXT_PUBLIC_INSTAGRAM_REDIRECT_URI")
    }
    if (!accountId) {
      throw new Error("Missing Env Var: INSTAGRAM_ACCOUNT_ID is required for Unified Login")
    }

    // 1. Exchange Code for Short-Lived User Token via Facebook Graph
    const tokenParams = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code,
    })
    const tokenRes = await fetch(`${GRAPH}/oauth/access_token?${tokenParams.toString()}`)
    const tokenData = await tokenRes.json()

    if (!tokenRes.ok || tokenData.error) {
      console.error("[v0] Token Error:", JSON.stringify(tokenData, null, 2))
      return NextResponse.json(
        { error: tokenData.error?.message || tokenData.error_description || "Token exchange failed" },
        { status: 400 },
      )
    }

    const shortToken = tokenData.access_token

    // 2. Exchange for Long-Lived Token (60 Days)
    const longParams = new URLSearchParams({
      grant_type: "fb_exchange_token",
      client_id: clientId,
      client_secret: clientSecret,
      fb_exchange_token: shortToken,
    })
    const longRes = await fetch(`${GRAPH}/oauth/access_token?${longParams.toString()}`)
    const longData = await longRes.json()
    const accessToken = longData.access_token || shortToken
    const expiresIn = Number(longData.expires_in) || 5184000

    // 3. Fetch IG Account profile directly (Unified Login /me returns System User)
    const profile = await fetchIgProfile(accessToken, accountId)
    const username = profile.username || `ig_${accountId}`

    // 4. Save/Update User
    const { error: upsertError } = await supabase.from("users").upsert(
      {
        id: accountId,
        username,
        access_token: accessToken,
        token_expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
        updated_at: new Date().toISOString(),
        business_account_id: accountId,
        page_id: accountId,
      },
      { onConflict: "id" },
    )
    if (upsertError) throw upsertError

    return buildSessionResponse(username, accountId, profile.profilePic, expiresIn)
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
