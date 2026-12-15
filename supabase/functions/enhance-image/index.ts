import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Maximum prompt length to prevent abuse
const MAX_PROMPT_LENGTH = 500;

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
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const lovableApiKey = Deno.env.get("LOVABLE_API_KEY")!;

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

    const { imageUrl, editPrompt: rawEditPrompt, enhancementType = "edit" } = await req.json();

    if (!imageUrl || typeof imageUrl !== 'string') {
      return new Response(
        JSON.stringify({ error: "Please provide a valid image" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    // Sanitize and validate edit prompt if provided
    const editPrompt = rawEditPrompt ? sanitizePrompt(String(rawEditPrompt)) : null;
    if (editPrompt && editPrompt.length > MAX_PROMPT_LENGTH) {
      return new Response(
        JSON.stringify({ error: `Edit prompt is too long. Maximum ${MAX_PROMPT_LENGTH} characters allowed.` }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    console.log("Enhancing image for user:", user.id, "type:", enhancementType);

    // Build the enhancement prompt based on type
    let enhancementPrompt = "";
    switch (enhancementType) {
      case "upscale":
        enhancementPrompt = "Enhance this image to higher quality and resolution while preserving all details. Make it sharper and clearer.";
        break;
      case "denoise":
        enhancementPrompt = "Remove noise and grain from this image while preserving important details and textures.";
        break;
      case "colorize":
        enhancementPrompt = "Add vibrant, natural colors to this image while maintaining the composition and details.";
        break;
      case "style-transfer":
        enhancementPrompt = editPrompt || "Apply an artistic style to this image.";
        break;
      case "background-remove":
        enhancementPrompt = "Remove the background from this image, keeping only the main subject with a transparent background.";
        break;
      case "edit":
      default:
        enhancementPrompt = editPrompt || "Enhance this image while maintaining its core composition.";
        break;
    }

    console.log("Enhancement prompt:", enhancementPrompt);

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

    // Use Lovable AI for image editing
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
            content: [
              {
                type: "text",
                text: enhancementPrompt,
              },
              {
                type: "image_url",
                image_url: {
                  url: imageUrl,
                },
              },
            ],
          },
        ],
        modalities: ["image", "text"],
      }),
    });

    if (!aiResponse.ok) {
      if (aiResponse.status === 429) {
        return new Response(
          JSON.stringify({ error: "Rate limit exceeded. Please try again later." }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 429 }
        );
      }
      if (aiResponse.status === 402) {
        return new Response(
          JSON.stringify({ error: "AI usage limit reached. Please add credits." }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 402 }
        );
      }
      const errorText = await aiResponse.text();
      console.error("AI Gateway error:", aiResponse.status, errorText);
      return new Response(
        JSON.stringify({ error: "Image enhancement failed. Please try again." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
      );
    }

    const aiData = await aiResponse.json();
    const enhancedImageBase64 = aiData.choices?.[0]?.message?.images?.[0]?.image_url?.url;

    if (!enhancedImageBase64) {
      console.error("No enhanced image in AI response");
      return new Response(
        JSON.stringify({ error: "Image enhancement failed. Please try again." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
      );
    }

    console.log("Image enhanced successfully");

    // Convert base64 to blob and upload to Supabase Storage
    const base64Data = enhancedImageBase64.split(",")[1];
    const imageBuffer = Uint8Array.from(atob(base64Data), (c) => c.charCodeAt(0));
    
    const fileName = `${user.id}/${crypto.randomUUID()}-enhanced.png`;
    const { error: uploadError } = await supabase.storage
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

    const enhancedImageUrl = signedUrlData.signedUrl;
    console.log("Enhanced image uploaded with signed URL");

    // Save enhancement to database as a generation
    const { data: generation, error: insertError } = await supabase
      .from("generations")
      .insert({
        id: generationId,
        user_id: user.id,
        prompt: `[${enhancementType}] ${enhancementPrompt}`,
        enhanced_prompt: enhancementPrompt,
        style: enhancementType,
        resolution: "1024x1024",
        image_url: enhancedImageUrl,
        storage_path: fileName,
        settings: { enhancementType, originalImage: imageUrl },
      })
      .select()
      .single();

    if (insertError) {
      console.error("Insert error:", insertError);
      return new Response(
        JSON.stringify({ error: "Failed to save enhancement. Please try again." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
      );
    }

    // Log audit event for image enhancement
    const ipAddress = req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "unknown";
    const userAgent = req.headers.get("user-agent") || "unknown";
    
    await supabase.rpc("log_audit_event", {
      p_user_id: user.id,
      p_action: "image_enhancement",
      p_resource_type: "generation",
      p_resource_id: generation.id,
      p_details: {
        model: "gemini-2.5-flash-image-preview",
        enhancement_type: enhancementType,
        prompt_length: enhancementPrompt.length,
        credits_remaining: creditsRemaining,
      },
      p_ip_address: ipAddress,
      p_user_agent: userAgent,
    });

    console.log("Enhancement complete:", generation.id);

    return new Response(
      JSON.stringify({
        success: true,
        generation,
        enhancedImageUrl,
        creditsRemaining: creditsRemaining,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("Error in enhance-image:", error);
    return new Response(
      JSON.stringify({ error: "An unexpected error occurred. Please try again." }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
    );
  }
});
