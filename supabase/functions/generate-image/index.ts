import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { hasPaidStyleAccess } from "../_shared/styleEntitlement.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Maximum prompt length to prevent abuse
const MAX_PROMPT_LENGTH = 1000;

// Sanitize prompt by removing control characters and excessive whitespace
function sanitizePrompt(input: string): string {
  return input
    .replace(/[\x00-\x1F\x7F]/g, '') // Remove control characters
    .replace(/\s+/g, ' ') // Normalize whitespace
    .trim();
}

const ALLOWANCE_MESSAGES: Record<string, string> = {
  INSUFFICIENT_CREDITS: "Insufficient credits. Please upgrade or wait for daily refresh.",
  MONTHLY_LIMIT_EXCEEDED: "Monthly image limit reached for your plan.",
  PROFILE_REQUIRED: "Your profile is not set up yet. Please sign in again.",
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const lovableApiKey = Deno.env.get("LOVABLE_API_KEY");
    if (!supabaseUrl || !supabaseServiceKey || !lovableApiKey) throw new Error("Service configuration unavailable");

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Get user from auth header
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "Authentication required" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 401 }
      );
    }

    const { data: { user }, error: authError } = await supabase.auth.getUser(
      authHeader.replace("Bearer ", "")
    );

    if (authError || !user) {
      return new Response(
        JSON.stringify({ error: "Authentication required" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 401 }
      );
    }

    const { prompt: rawPrompt, style, resolution = "1024x1024", settings = {} } = await req.json();

    // Validate and sanitize prompt
    if (!rawPrompt || typeof rawPrompt !== 'string') {
      return new Response(
        JSON.stringify({ error: "Please provide a valid prompt" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    const prompt = sanitizePrompt(rawPrompt);

    if (prompt.length === 0) {
      return new Response(
        JSON.stringify({ error: "Prompt cannot be empty" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    if (prompt.length > MAX_PROMPT_LENGTH) {
      return new Response(
        JSON.stringify({ error: `Prompt is too long. Maximum ${MAX_PROMPT_LENGTH} characters allowed.` }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    console.log("Generating image for user:", user.id);

    // Apply style template if provided
    let enhancedPrompt = prompt;
    if (style) {
      const { data: template, error: templateError } = await supabase
        .from("style_templates")
        .select("prompt_template, is_premium")
        .eq("name", style)
        .maybeSingle();

      if (templateError) throw new Error("Unable to verify style access");
      if (template?.is_premium) {
        const { data: subscription, error: subscriptionError } = await supabase
          .from("subscribers")
          .select("subscribed, subscription_tier, subscription_end")
          .eq("user_id", user.id)
          .maybeSingle();

        if (subscriptionError) throw new Error("Unable to verify style access");
        if (!hasPaidStyleAccess(subscription)) {
          return new Response(
            JSON.stringify({ error: "An active paid plan is required for this style", code: "PREMIUM_STYLE_REQUIRED" }),
            { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 403 },
          );
        }
      }

      if (template) {
        enhancedPrompt = template.prompt_template.replace("{prompt}", prompt);
      }
    }

    console.log("Enhanced prompt:", enhancedPrompt);

    // Reserve allowance atomically before any provider spend (locks the profile row).
    const generationId = crypto.randomUUID();
    const { data: allowance, error: allowanceError } = await supabase.rpc("reserve_secure_generation", {
      p_user_id: user.id,
      p_request_id: generationId,
    });
    if (allowanceError || !allowance) {
      console.error("Allowance check error:", allowanceError);
      return new Response(
        JSON.stringify({ error: "Unable to verify image allowance", code: "USAGE_CHECK_FAILED" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 503 }
      );
    }
    if (allowance.allowed !== true) {
      return new Response(
        JSON.stringify({ error: ALLOWANCE_MESSAGES[allowance.code] ?? "Image allowance unavailable. Please check your plan and credits.", code: allowance.code }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: allowance.status ?? 403 }
      );
    }
    const creditsRemaining = allowance.tier === "free" ? allowance.credits_remaining : "unlimited";

    // Generate image using Lovable AI Gateway
    const aiResponse = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${lovableApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "google/gemini-2.5-flash-image-preview",
        messages: [
          {
            role: "user",
            content: enhancedPrompt,
          },
        ],
        modalities: ["image", "text"],
      }),
    });

    if (!aiResponse.ok) {
      const errorText = await aiResponse.text();
      console.error("AI Gateway error:", aiResponse.status, errorText);
      return new Response(
        JSON.stringify({ error: "Image generation failed. Please try again." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
      );
    }

    const aiData = await aiResponse.json();
    const imageBase64 = aiData.choices?.[0]?.message?.images?.[0]?.image_url?.url;

    if (!imageBase64) {
      console.error("No image in AI response");
      return new Response(
        JSON.stringify({ error: "Image generation failed. Please try again." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
      );
    }

    console.log("Image generated successfully");

    // Convert base64 to blob and upload to Supabase Storage
    const base64Data = imageBase64.split(",")[1];
    const imageBuffer = Uint8Array.from(atob(base64Data), (c) => c.charCodeAt(0));
    
    const fileName = `${user.id}/${crypto.randomUUID()}.png`;
    const { data: uploadData, error: uploadError } = await supabase.storage
      .from("generated-images")
      .upload(fileName, imageBuffer, {
        contentType: "image/png",
        upsert: false,
      });

    if (uploadError) {
      console.error("Upload error:", uploadError);
      return new Response(
        JSON.stringify({ error: "Failed to save image. Please try again." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
      );
    }

    // Get signed URL (valid for 1 hour)
    const { data: signedUrlData, error: signedUrlError } = await supabase.storage
      .from("generated-images")
      .createSignedUrl(fileName, 3600);

    if (signedUrlError || !signedUrlData?.signedUrl) {
      console.error("Signed URL error:", signedUrlError);
      return new Response(
        JSON.stringify({ error: "Failed to process image. Please try again." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
      );
    }

    const imageUrl = signedUrlData.signedUrl;
    console.log("Image uploaded to storage with signed URL");

    // Save generation to database
    const { data: generation, error: insertError } = await supabase
      .from("generations")
      .insert({
        id: generationId,
        user_id: user.id,
        prompt,
        enhanced_prompt: enhancedPrompt,
        style,
        resolution,
        image_url: imageUrl,
        storage_path: fileName,
        settings,
      })
      .select()
      .single();

    if (insertError) {
      console.error("Insert error:", insertError);
      return new Response(
        JSON.stringify({ error: "Failed to save generation. Please try again." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
      );
    }

    // Log audit event for image generation
    const ipAddress = req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "unknown";
    const userAgent = req.headers.get("user-agent") || "unknown";
    
    await supabase.rpc("log_audit_event", {
      p_user_id: user.id,
      p_action: "image_generation",
      p_resource_type: "generation",
      p_resource_id: generation.id,
      p_details: {
        model: "gemini-2.5-flash-image-preview",
        style: style || "none",
        resolution,
        prompt_length: prompt.length,
        credits_remaining: creditsRemaining,
      },
      p_ip_address: ipAddress,
      p_user_agent: userAgent,
    });

    console.log("Generation complete:", generation.id);

    return new Response(
      JSON.stringify({
        success: true,
        generation,
        creditsRemaining: creditsRemaining,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("Error in generate-image:", error);
    return new Response(
      JSON.stringify({ error: "An unexpected error occurred. Please try again." }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
    );
  }
});
