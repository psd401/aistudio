import { NextRequest, NextResponse } from "next/server"
import { createRole, executeSQL, checkUserRoleByCognitoSub } from "@/lib/db/data-api-adapter"
import { requireRole } from "@/lib/auth/role-helpers"
import { getServerSession } from "@/lib/auth/server-session"

export async function GET() {
  try {
    // Check authentication using AWS Cognito
    const session = await getServerSession()
    if (!session || !session.sub) {
      return NextResponse.json(
        { isSuccess: false, message: "Unauthorized" },
        { status: 401 }
      )
    }

    // Check if user is admin
    const isAdmin = await checkUserRoleByCognitoSub(session.sub, 'administrator')
    if (!isAdmin) {
      return NextResponse.json(
        { isSuccess: false, message: "Forbidden - Admin access required" },
        { status: 403 }
      )
    }

    // Get all roles
    const result = await executeSQL({
      sql: 'SELECT name FROM roles ORDER BY name',
      database: 'aistudio',
      secretArn: process.env.DB_SECRET_ARN!,
      resourceArn: process.env.DB_RESOURCE_ARN!,
    })

    const roles = result.records?.map(record => ({
      id: record[0].stringValue!,
      name: record[0].stringValue!,
    })) || []

    return NextResponse.json({
      isSuccess: true,
      data: roles
    })
  } catch (error) {
    return NextResponse.json(
      { 
        isSuccess: false, 
        message: error instanceof Error ? error.message : "Failed to fetch roles"
      },
      { status: 500 }
    )
  }
}

export async function POST(request: NextRequest) {
  try {
    await requireRole("administrator")
    
    const body = await request.json()
    const role = await createRole(body)
    
    return NextResponse.json({ role })
  } catch (error: any) {
    console.error("Error creating role:", error)
    return NextResponse.json(
      { error: error.message || "Failed to create role" },
      { status: 500 }
    )
  }
} 